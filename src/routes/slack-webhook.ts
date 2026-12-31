// POST /webhooks/slack: Slack's Events API, buttons and slash commands over HTTP. Slack signs the raw bytes, so the signature is the
// only proof of who asks: no session or token counts here (server.ts lets this path through without one).
import http from 'node:http';
import { loadSlackSecrets, verifySlackSignature } from '../lib/slack.ts';
import { fieldsOf, parseJson } from '../lib/unknown.ts';
import { readRawBody, send } from './http.ts';
import { cfg, TEAM_MODE } from './runtime.ts';
import { slackBridge } from './services.ts';

/** The envelope Slack's Socket Mode would send for this body: JSON is an event, a form is a button (`payload`) or a slash
 *  command. Throws on JSON that cannot be read. */
export function slackEnvelope(raw: string, contentType: string): { type: string; payload: unknown } {
  if (!contentType.toLowerCase().includes('application/x-www-form-urlencoded')) return { type: 'events_api', payload: parseJson(raw || '{}') };
  const form = new URLSearchParams(raw), button = form.get('payload');
  return button !== null ? { type: 'interactive', payload: parseJson(button) } : { type: 'slash_commands', payload: Object.fromEntries(form.entries()) };
}

export async function slackWebhook(req: http.IncomingMessage, res: http.ServerResponse) {
  if (!TEAM_MODE || !cfg.team.slack.enabled) return send(res, 404, { error: 'slack webhook disabled' });
  const secrets = loadSlackSecrets();
  const raw = await readRawBody(req, 256 * 1024);
  const ts = String(req.headers['x-slack-request-timestamp'] || ''), sig = String(req.headers['x-slack-signature'] || '');
  if (!verifySlackSignature(raw, ts, sig, secrets.signing_secret)) return send(res, 401, { error: 'invalid Slack signature' });
  let envelope: ReturnType<typeof slackEnvelope>;
  try { envelope = slackEnvelope(raw, String(req.headers['content-type'] || '')); } catch { return send(res, 400, { error: 'invalid JSON' }); }
  const { type, challenge } = fieldsOf(envelope.payload);
  if (type === 'url_verification' && typeof challenge === 'string') return send(res, 200, { challenge });
  return send(res, 200, await slackBridge.handleInboundEnvelope(envelope));
}
