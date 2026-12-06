import type { Job, ModelOutputRecord, ModelRequest, ModelToolContinuation, ProviderConfig, ProviderProtocol, WritingActivity } from '../shared/types.js';
import { buildRequestSnapshot, MAX_TOOL_ROUNDS } from './providers.js';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Only finished calls with an actual return value can supply material for another attempt. */
export function hasReturnedToolResult(activity: WritingActivity): boolean {
  return activity.kind === 'tool' && Boolean(activity.name) && activity.status !== 'running' && activity.result !== undefined;
}

function isToolResult(protocol: ProviderProtocol, message: unknown): boolean {
  if (!record(message)) return false;
  if (protocol === 'openai-chat') return message.role === 'tool';
  if (protocol === 'openai-responses') return message.type === 'function_call_output';
  if (message.role !== 'user') return false;
  if (protocol === 'gemini') return Array.isArray(message.parts) && message.parts.some(part => record(part) && record(part.functionResponse));
  return Array.isArray(message.content) && message.content.some(part => record(part) && part.type === 'tool_result');
}

/** Pre-cursor versions already recorded the provider round on each executed tool activity. */
function legacyTurn(activities: WritingActivity[], scope: unknown) {
  const prefix = typeof scope === 'string' ? scope + ':' : '';
  const rounds = activities.flatMap(activity => {
    if (!activity.id.startsWith(prefix)) return [];
    const match = /^round-(\d+):tool:/.exec(activity.id.slice(prefix.length));
    return match ? [Number(match[1])] : [];
  });
  if (!rounds.length || activities.some(activity => activity.name === 'load_extension')) return;
  return { round: rounds.reduce((highest, current) => Math.max(highest, current), 0), callCount: rounds.length, proseLength: 0 };
}

/** A failed outbound request already contains the signed assistant turns and their tool answers.
 * Copy only its conversation into the current wire configuration. Never execute calls from the log. */
export function recoverWritingConversation(job: Job, output: ModelOutputRecord | undefined, provider: ProviderConfig, request: ModelRequest, activities: WritingActivity[], draft: string): ModelToolContinuation | undefined {
  if (!output?.request || output.jobId !== job.id || output.branchId !== job.branchId || output.projectId !== job.projectId || output.baseRevisionId !== job.baseRevisionId || output.stage !== 'writing') return;
  // A successful response may have executed more tools AFTER this request was sent.
  // In that case the caller will supply all returned results from the activity log instead.
  if (output.httpStatus !== undefined && output.httpStatus < 400 && !output.incomplete && (!output.diagnostics || output.diagnostics.transport === 'http')) return;
  const snapshot = output.request;
  if (snapshot.protocol !== provider.protocol || snapshot.model !== provider.model || snapshot.writingTurn && snapshot.writingTurn.providerId !== provider.id) return;
  const cursor = snapshot.writingTurn ?? legacyTurn(activities, job.payload.writingActivityScope);
  if (!cursor || cursor.round < 1 || cursor.round > MAX_TOOL_ROUNDS || cursor.callCount < 1 || cursor.callCount > MAX_TOOL_ROUNDS * 4 || cursor.proseLength > draft.length) return;
  const initial = buildRequestSnapshot(provider, request);
  if (snapshot.url !== initial.url) return;
  let previous: unknown;
  try { previous = JSON.parse(snapshot.body); } catch { return; }
  if (!record(previous)) return;
  const body = JSON.parse(initial.body) as Record<string, unknown>;
  const key = provider.protocol === 'openai-responses' ? 'input' : provider.protocol === 'gemini' ? 'contents' : 'messages';
  const history = previous[key];
  const start = typeof body[key] === 'string' ? [{ role: 'user', content: body[key] }] : body[key];
  if (!Array.isArray(history) || !Array.isArray(start) || history.length <= start.length || !history.slice(start.length).some(message => isToolResult(provider.protocol, message))) return;
  if (JSON.stringify(history.slice(0, start.length)) !== JSON.stringify(start)) return;
  if (['system', 'instructions', 'systemInstruction', 'tools'].some(field => JSON.stringify(body[field]) !== JSON.stringify(previous[field]))) return;
  body[key] = history;
  return {
    protocol: provider.protocol, model: provider.model, body, round: cursor.round, callCount: cursor.callCount,
    text: draft.slice(0, cursor.proseLength), inputTokens: 0, outputTokens: 0,
    writingOutputMode: request.writingOutputMode, textFilter: request.textFilter, responseCarrier: request.responseCarrier,
    messageTransform: request.messageTransform, extensionLoads: snapshot.writingTurn?.extensionLoads, turnPrompts: request.turnPrompts,
  };
}
