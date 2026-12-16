import authRoutes from './auth.js';
import registryRoutes from './registry.js';
import telephonyRoutes from './telephony.js';
import directoryRoutes from './directory.js';
import workspaceRoutes from './workspace.js';
import mediaRoutes from './media.js';
import systemsRoutes from './systems.js';
import ontrakRoutes from './ontrak.js';
import interviewsRoutes from './interviews.js';
import interviewAgentRoutes from './interview-agents.js';
import softphoneRoutes from './softphone.js';
import voiceRoutes from './voice.js';
import heartbeatRoutes from './heartbeat.js';
import systemRoutes from './system.js';
import payRoutes from './pay.js';
import smsRoutes from './sms.js';
import phoneTextsRoutes from './phone-texts.js';
import marketingRoutes from './marketing.js';
import portalRoutes from './portal.js';
import meRoutes from './me.js';
import carrierRoutes from './carriers.js';
import setupRoutes from './setup.js';
import onboardingRoutes from './onboarding.js';
import secureRoutes from './secure.js';
import crmRoutes from './crm.js';
import mailRoutes from './mail.js';
import ataRoutes from './ata.js';
import routingRoutes from './routing.js';
import agentRoutes, { agentAdminRoutes } from './agent.js';
import aiNumbersRoutes from './ai-numbers.js';
import ttsBridgeRoutes from './tts-bridge.js';

/** Everything under /api. */
export async function registerRoutes(app) {
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(registryRoutes);
  await app.register(telephonyRoutes);
  await app.register(directoryRoutes);
  await app.register(workspaceRoutes);
  await app.register(mediaRoutes);
  await app.register(systemsRoutes);
  // OnTrak: the portal's own account table, and the evidence ledger its writes
  // are recorded in. Reads are staff-wide; writes are the named administrators'.
  await app.register(ontrakRoutes);
  // Graded mock interviews: the Capstone dashboard's reports, now a page here.
  await app.register(interviewsRoutes);
  // The interviewers themselves: a brief, a number, and a Dograh workflow.
  await app.register(interviewAgentRoutes);
  await app.register(softphoneRoutes);
  // Voiceprints: enrollment, checks and the gate a softphone session spends.
  await app.register(voiceRoutes);
  // OpenAI-compatible speech bridge for Dograh's voice runtime. It has its own
  // bearer-key check (the platform's Dograh API key), so it does not expect a
  // console session.
  await app.register(ttsBridgeRoutes);
  // Devices authenticate themselves, so this sits outside the session surface.
  await app.register(heartbeatRoutes);
  await app.register(systemRoutes);
  // Public invoice payment links and Stripe's webhook: no session, by design.
  await app.register(payRoutes);
  // Inbound texts: the carrier's callback, gated by a token rather than a
  // session, and what the console reports about the switch's own SMS path.
  await app.register(smsRoutes);
  // The handset's XML Browser: the same texts as the console, with a Delete
  // softkey, gated by a token the phone carries in its provisioning profile.
  await app.register(phoneTextsRoutes);
  // Outbound campaigns over the voice agents, with a graded report.
  await app.register(marketingRoutes);
  // The public pricing page, subscriptions and the plan/feature admin.
  await app.register(portalRoutes);
  // A customer's own surface: their line, plan and invoices, and nothing else.
  await app.register(meRoutes);
  // Buying and releasing numbers at the carrier, and what they cost.
  await app.register(carrierRoutes);
  // First run: the line, number and registration that make a fresh install
  // able to place a call at all.
  await app.register(setupRoutes);
  // The required first login: terms, details, a proved address and phone, and a
  // line. Staff and customers both walk through it.
  await app.register(onboardingRoutes);
  // Internal secure messaging: a channel with no carrier and no per-message
  // cost, sealed at rest.
  await app.register(secureRoutes);
  // The operator's customer panel: one identity with its lines, bills, calls,
  // tickets and notes joined, plus the money a bill was actually settled with.
  await app.register(crmRoutes);
  // Customer mailboxes: one per account, named after the number held, on the
  // Stalwart server the operator points Settings at.
  await app.register(mailRoutes);
  // The analog adaptor: the Telno HT8022026. Reads the box over the LAN with a
  // client that survives its firmware's malformed HTTP, and answers in JSON.
  // The routing document a Cantus gateway polls: machine-read, key-scoped.
  await app.register(routingRoutes);
  // What the voice agent files on a call: messages, callbacks, appointments,
  // and the email a caller asked for. Key-protected, never anonymous.
  await app.register(agentRoutes, { prefix: '/public/agent' });
  await app.register(agentAdminRoutes);
  // The staff view of the AI Numbers join: which DIDs an agent answers, the
  // one step that makes a spare DID one, and the MCP client that reaches it.
  await app.register(aiNumbersRoutes);
  await app.register(ataRoutes);
}

export default registerRoutes;
