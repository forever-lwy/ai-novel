import { ZodError } from 'zod';
import type { Response } from 'undici';
import { providerFetch } from './outbound.js';
import { createSecretStreamRedactor, redactSseFragments, secretVariants } from './stream-redaction.js';
import type { CapturedModelResponse, ModelActivityEvent, ModelRequest, ModelRequestSnapshot, ModelResult, ModelToolCall, ModelToolContinuation, ModelTransportDiagnostics, OutputIssue, ProviderConfig, ThinkingSource } from '../shared/types.js';
import { DEFAULT_MODEL_TIMEOUT_MS, providerWireOptions, validateProviderOptions } from './provider-options.js';
import { createStreamActivityEmitter, createStreamEndDetector, createStreamTextEmitter, emitResponseActivities, parseModelStream, streamFrameFragments } from './model-stream.js';
import { chapterBudgetInstruction, chapterBudgetReached } from '../shared/rpg-chapter.js';
import { renderRule, runtimeRules, STRUCTURED_OUTPUT_INSTRUCTION, TOOL_JSON_INSTRUCTION, TOOL_RESULT_REVIEW_INSTRUCTION } from '../shared/prompt-runtime.js';
import { EXTRACTION_SUBMISSION_NAME, EXTRACTION_TOOL_INSTRUCTION } from '../shared/extraction-output.js';
import { partialWritingProse, unpackWritingResponse, writingResponseTool, WRITING_RESPONSE_NAME } from '../shared/writing-output.js';
import { cleanDramatronText, createDramatronTextFilter } from '../shared/dramatron-output.js';
import { archiveCarrierMessages, carrierInstruction, responseCarrierTool, unpackResponseCarrier, type PreviewMessageText } from '../shared/response-carrier.js';
import { parseToolArguments } from '../shared/tool-arguments.js';
import { rebornMessages } from '../shared/reborn-messages.js';
export { validateProviderOptions } from './provider-options.js';

export const MODEL_TIMEOUT_MS = DEFAULT_MODEL_TIMEOUT_MS;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_ROUNDS = 100;

type JsonObject = Record<string, any>;

/** Charges returned by a provider remain visible even when its output is rejected. */
export class ModelOutputError extends Error {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly issues?: OutputIssue[];
  constructor(message: string, tokens: { inputTokens: number; outputTokens: number }, issues?: OutputIssue[]) {
    super(message);
    this.name = 'ModelOutputError';
    this.inputTokens = tokens.inputTokens;
    this.outputTokens = tokens.outputTokens;
    this.issues = issues;
  }
}

/** A completed tool turn is waiting for a human answer, without an open request. */
export class ModelInteractionPause extends Error {
  inputTokens = 0;
  outputTokens = 0;
  usageEstimated?: boolean;
  constructor(message = '等待用户选择。') {
    super(message);
    this.name = 'ModelInteractionPause';
  }
}

/** A chapter boundary preserves its next choice instead of continuing this request. */
export class ModelChapterComplete extends Error {
  constructor() {
    super('本章已到达自然分章节点。');
    this.name = 'ModelChapterComplete';
  }
}

function endpoint(baseUrl: string, suffix: string): URL {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('模型服务地址无效，请填写完整的 HTTP 或 HTTPS 地址。'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('模型服务地址仅支持 HTTP/HTTPS，且不能在地址中包含用户名或密码。');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${suffix}`;
  url.hash = '';
  return url;
}

function usage(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.ceil(value) : 0;
}

function object(value: unknown): value is JsonObject { return value !== null && typeof value === 'object' && !Array.isArray(value); }
const objects = (value: unknown): JsonObject[] => Array.isArray(value) ? value.filter(object) : [];
const credentialName = (name: string) => /^(?:authorization|proxyauthorization|apikey|xapikey|xgoogapikey|accesstoken|refreshtoken|idtoken|authtoken|token|secret|clientsecret|password|cookie|setcookie|cfaccessjwtassertion|cfaccessclientsecret|cfaccessclientid|session|sessionid|sid)$/i.test(name.replace(/[-_\s]/g, ''));

function redactKnown(text: string, key?: string): string {
  for (const secret of new Set([key, key?.trim()].filter((value): value is string => Boolean(value)))) {
    for (const variant of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) text = text.split(variant).join('[REDACTED]');
  }
  return text;
}

/** Redact credential assignments even if the last JSON string/value was cut off. */
function redactAssignments(text: string): string {
  const ranges: { start: number; end: number }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] !== '"') { cursor++; continue; }
    const nameStart = cursor++;
    let closed = false;
    while (cursor < text.length) { if (text[cursor] === '\\') { cursor += 2; continue; } if (text[cursor++] === '"') { closed = true; break; } }
    if (!closed) break;
    const nameEnd = cursor;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (text[cursor] !== ':') continue;
    cursor++;
    let name: string;
    try { name = JSON.parse(text.slice(nameStart, nameEnd)); } catch { continue; }
    if (!credentialName(name)) continue;
    let start = cursor;
    while (start < text.length && /\s/.test(text[start])) start++;
    let end = start;
    if (text[start] === '"') {
      end++;
      while (end < text.length) { if (text[end] === '\\') { end += 2; continue; } if (text[end++] === '"') break; }
    } else if (text[start] === '{' || text[start] === '[') {
      let depth = 0; let inString = false;
      for (; end < text.length; end++) {
        const char = text[end];
        if (inString) { if (char === '\\') end++; else if (char === '"') inString = false; continue; }
        if (char === '"') inString = true;
        else if (char === '{' || char === '[') depth++;
        else if (char === '}' || char === ']') { if (--depth === 0) { end++; break; } }
      }
    } else { while (end < text.length && !/[,}\]\s]/.test(text[end])) end++; }
    ranges.push({ start, end: Math.min(end, text.length) });
    cursor = Math.max(end, cursor);
  }
  for (let index = ranges.length - 1; index >= 0; index--) {
    const { start, end } = ranges[index]; text = `${text.slice(0, start)}"[REDACTED]"${text.slice(end)}`;
  }
  return text;
}

/** Preserve original response formatting unless credentials must be removed. */
function redactPayload(text: string, key?: string, nesting = 0): string {
  if (/^\s*(?::|event:|data:)/.test(text)) text = redactSseFragments(text, key ? [key] : []);
  const safe = redactAssignments(redactKnown(text, key));
  if (nesting >= 8) return safe;
  try {
    const parsed: unknown = JSON.parse(safe);
    if (!object(parsed) && !Array.isArray(parsed)) return safe;
    const queue: JsonObject[] = [parsed]; let changed = false;
    while (queue.length) {
      const item = queue.pop()!;
      for (const field of Object.keys(item)) {
        const value: unknown = item[field];
        if (credentialName(field)) { if (value !== '[REDACTED]') { item[field] = '[REDACTED]'; changed = true; } }
        else if (typeof value === 'string') {
          const redacted = redactPayload(value, key, nesting + 1);
          if (redacted !== value) { item[field] = redacted; changed = true; }
        } else if (object(value) || Array.isArray(value)) queue.push(value);
      }
    }
    return changed ? JSON.stringify(parsed) : safe;
  } catch { return safe; }
}

/** Apply identical redaction to automatic responses and user-pasted artifacts. */
export function redactModelPayload(text: string, keys: string[] = []): string {
  let safe = redactPayload(text);
  for (const key of [...new Set(keys.filter(Boolean))].sort((a, b) => b.length - a.length)) safe = redactPayload(safe, key);
  return safe;
}

export function redactKnownSecrets(text: string, keys: string[]) {
  for (const key of secretVariants(keys)) text = text.split(key).join('[REDACTED]');
  return text;
}

function redactWirePayload(text: string, key?: string): string {
  if (!/^\s*(?::|event:|data:)/.test(text)) return redactPayload(text, key);
  text = redactSseFragments(text, key ? [key] : []);
  // SSE is a sequence of JSON documents, not one document. Inspect each data
  // field so credentials nested in a stringified model reply are also removed.
  return text.split(/(\r\n\r\n|\n\n|\r\r)/).map(block => {
    const lines = block.split(/\r\n|\r|\n/);
    const fields = lines.filter(line => line.startsWith('data:'));
    if (!fields.length) return redactPayload(block, key);
    const payload = fields.map(line => line.slice(5).replace(/^ /, '')).join('\n');
    const redacted = redactPayload(payload, key);
    if (redacted === payload) return redactPayload(block, key);
    let written = false;
    return lines.flatMap(line => {
      if (!line.startsWith('data:')) return [redactKnown(line, key)];
      if (written) return [];
      written = true; return redacted.split('\n').map(value => `data: ${value}`);
    }).join('\n');
  }).join('');
}

function responseText(protocol: ProviderConfig['protocol'], data: JsonObject): string {
  switch (protocol) {
    case 'openai-chat': return typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '';
    case 'openai-responses': return objects(data.output).flatMap(item => objects(item.content)).filter(part => part.type === 'output_text' && typeof part.text === 'string').map(part => part.text).join('\n');
    case 'gemini': return objects(data.candidates?.[0]?.content?.parts).filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('\n');
    case 'claude': return objects(data.content).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  }
}

function outputIncomplete(protocol: ProviderConfig['protocol'], data: JsonObject): boolean {
  return protocol === 'openai-chat' ? data.choices?.[0]?.finish_reason === 'length'
    : protocol === 'openai-responses' ? data.status === 'incomplete'
    : protocol === 'gemini' ? data.candidates?.[0]?.finishReason === 'MAX_TOKENS'
    : data.stop_reason === 'max_tokens';
}

interface PreviewText { message: PreviewMessageText; budget: (text: string) => string }
function requestBody(config: ProviderConfig, request: ModelRequest, preview?: PreviewText) {
  const tokens = request.maxOutputTokens ?? config.maxOutputTokens;
  validateProviderOptions(config, tokens);
  if (!config.model.trim()) throw new Error('请先填写模型名称。');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const key = config.apiKey?.trim();
  const options = providerWireOptions(config);
  const stream = Boolean(request.onTextDelta) || (config.stream ?? true);
  const output = request.structuredOutput;
  const writingTool = request.writingOutputMode === 'tool';
  if (writingTool && output) throw new Error('正文工具通道不能与资料结构化输出同时使用。');
  if (output && (request.tools?.length || request.continuation)) throw new Error('资料输出模式不能与检索工具或多轮续接同时使用。');
  const submission = output?.mode === 'tool' ? output : undefined;
  const schema = output?.mode === 'json_schema' ? output.schema : undefined;
  const carrier = writingTool ? request.responseCarrier : undefined;
  const archive = carrier?.archive ? archiveCarrierMessages(request, preview?.message) : undefined;
  const writingSubmission = writingTool && !carrier ? writingResponseTool(request.tools ?? []) : undefined;
  const forced = submission ?? writingSubmission;
  const tools = submission ? [{ name: submission.name, description: submission.description, parameters: submission.schema }] : writingSubmission ? [writingSubmission] : [...(request.tools ?? []), ...(carrier ? [responseCarrierTool(carrier, archive?.description, archive?.fieldDescription)] : [])];
  if (carrier && (request.tools ?? []).some(tool => tool.name === carrier.name)) throw new Error('结果工具名称与实际工具重复。');
  const sourceMessages = request.messages?.length ? request.messages : undefined;
  const prefixLength = request.presetMessageCount ?? sourceMessages?.length ?? 0;
  const plain = (message: NonNullable<ModelRequest['messages']>[number]) => ({ role: message.role, content: preview?.message(message, message.content) ?? message.content });
  const messages = archive?.messages ?? (request.messageTransform === 'reborn' && sourceMessages
    ? [...rebornMessages(sourceMessages.slice(0, prefixLength), preview?.message), ...sourceMessages.slice(prefixLength).map(plain)]
    : sourceMessages?.map(plain));
  const system = messages ? messages.filter(message => message.role === 'system').map(message => message.content).join('\n\n') : request.system;
  if (stream) headers.Accept = 'text/event-stream';
  switch (config.protocol) {
    case 'openai-chat':
      if (key) headers.Authorization = `Bearer ${key}`;
      return { url: endpoint(config.baseUrl, 'chat/completions'), headers, body: {
        model: config.model, messages: messages ? messages.map(message => ({ ...message })) : [{ role: 'system', content: request.system }, { role: 'user', content: request.prompt }],
        ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) } : {}),
        [config.openaiMaxTokensField ?? 'max_tokens']: tokens, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), ...options,
        ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: output!.name, strict: true, schema } } } : {}),
        ...(forced ? { tool_choice: { type: 'function', function: { name: forced.name } }, parallel_tool_calls: false } : {}),
      } };
    case 'openai-responses':
      if (key) headers.Authorization = `Bearer ${key}`;
      return { url: endpoint(config.baseUrl, 'responses'), headers, body: {
        model: config.model, ...(messages ? { input: messages.map(message => ({ ...message })) } : { instructions: request.system, input: request.prompt }), max_output_tokens: tokens, stream, store: false, ...options,
        ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })) } : {}),
        ...(schema ? { text: { format: { type: 'json_schema', name: output!.name, strict: true, schema } } } : {}),
        ...(forced ? { tool_choice: { type: 'function', name: forced.name }, parallel_tool_calls: false } : {}),
      } };
    case 'gemini':
      if (key) headers['x-goog-api-key'] = key;
      const url = endpoint(config.baseUrl, `models/${encodeURIComponent(config.model.replace(/^models\//, ''))}:${stream ? 'streamGenerateContent' : 'generateContent'}`);
      if (stream) url.searchParams.set('alt', 'sse');
      return { url, headers, body: {
        ...(!messages || system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: messages ? messages.filter(message => message.role !== 'system').map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] })) : [{ role: 'user', parts: [{ text: request.prompt }] }],
        generationConfig: { maxOutputTokens: tokens, ...options, ...(schema ? { responseMimeType: 'application/json', responseJsonSchema: schema } : {}) },
        ...(tools.length ? { tools: [{ functionDeclarations: tools.map(tool => ({ name: tool.name, description: tool.description, [forced ? 'parametersJsonSchema' : 'parameters']: tool.parameters })) }] } : {}),
        ...(forced || (stream && tools.length && config.geminiStreamFunctionCallArguments !== undefined) ? { toolConfig: { functionCallingConfig: {
          ...(forced ? { mode: 'ANY', allowedFunctionNames: [forced.name] } : {}),
          ...(stream && tools.length && config.geminiStreamFunctionCallArguments !== undefined ? { streamFunctionCallArguments: config.geminiStreamFunctionCallArguments } : {}),
        } } } : {}),
      } };
    case 'claude':
      if (key) headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
      return { url: endpoint(config.baseUrl, 'messages'), headers, body: {
        model: config.model, ...(!messages || system ? { system } : {}), messages: messages ? messages.filter(message => message.role !== 'system').map(message => ({ ...message })) : [{ role: 'user', content: request.prompt }], max_tokens: tokens, stream, ...options,
        ...(tools.length ? { tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) } : {}),
        ...(schema ? { output_config: { ...(object(options.output_config) ? options.output_config : {}), format: { type: 'json_schema', schema } } } : {}),
        // Auto preserves thinking and supports models that reject forced tool choice.
        // The submission instruction and response validation still require exactly one call.
        ...(forced ? { tool_choice: { type: 'auto', disable_parallel_tool_use: true } } : {}),
      } };
    default: throw new Error('不支持的模型接口协议。');
  }
}

function parseResult(protocol: ProviderConfig['protocol'], data: JsonObject, preserveWhitespace = false): ModelResult {
  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;
  switch (protocol) {
    case 'openai-chat': {
      const choice = data.choices?.[0];
      if (choice?.finish_reason === 'length') throw new Error('模型输出达到上限，内容已截断；请调高输出上限或缩小本次生成范围。');
      if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) throw new Error('模型服务未能完成这次内容请求。');
      if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new Error('模型未返回完整正文，请检查模型是否支持普通文本输出。');
      text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      inputTokens = usage(data.usage?.prompt_tokens); outputTokens = usage(data.usage?.completion_tokens);
      break;
    }
    case 'openai-responses': {
      if (data.status === 'incomplete') throw new Error('模型输出未完成或已截断；请调高输出上限或缩小本次生成范围。');
      if (data.error || (data.status && data.status !== 'completed')) throw new Error('模型服务未能完成这次内容请求。');
      const blocks = (Array.isArray(data.output) ? data.output : []).flatMap((item: JsonObject) => Array.isArray(item.content) ? item.content : []);
      if (blocks.some((block: JsonObject) => block.type === 'refusal')) throw new Error('模型服务未能完成这次内容请求。');
      text = blocks.filter((block: JsonObject) => block.type === 'output_text' && typeof block.text === 'string').map((block: JsonObject) => block.text).join('\n');
      inputTokens = usage(data.usage?.input_tokens); outputTokens = usage(data.usage?.output_tokens);
      break;
    }
    case 'gemini': {
      const candidate = data.candidates?.[0];
      if (candidate?.finishReason === 'MAX_TOKENS') throw new Error('模型输出达到上限，内容已截断；请调高输出上限或缩小本次生成范围。');
      if (data.promptFeedback?.blockReason || ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT'].includes(candidate?.finishReason)) throw new Error('模型服务拦截了本次输入或输出，未返回可用正文；请查看模型结束原因与拦截反馈。');
      if (candidate?.finishReason && candidate.finishReason !== 'STOP') throw new Error('模型服务未能完成这次内容请求；请查看记录中的模型结束原因。');
      text = (Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []).filter((part: JsonObject) => !part.thought && typeof part.text === 'string').map((part: JsonObject) => part.text).join('\n');
      inputTokens = usage(data.usageMetadata?.promptTokenCount);
      outputTokens = usage(data.usageMetadata?.candidatesTokenCount) + usage(data.usageMetadata?.thoughtsTokenCount);
      break;
    }
    case 'claude': {
      if (data.stop_reason === 'max_tokens') throw new Error('模型输出达到上限，内容已截断；请调高输出上限或缩小本次生成范围。');
      if (data.type === 'error' || (data.stop_reason && !['end_turn', 'stop_sequence'].includes(data.stop_reason))) throw new Error('模型服务未能完成这次内容请求。');
      text = (Array.isArray(data.content) ? data.content : []).filter((part: JsonObject) => part.type === 'text' && typeof part.text === 'string').map((part: JsonObject) => part.text).join('\n');
      inputTokens = usage(data.usage?.input_tokens) + usage(data.usage?.cache_creation_input_tokens) + usage(data.usage?.cache_read_input_tokens);
      outputTokens = usage(data.usage?.output_tokens);
      break;
    }
  }
  if (!text.trim()) throw new Error('模型返回了空内容，请检查模型和接口协议是否匹配。');
  return { text: preserveWhitespace ? text : text.trim(), inputTokens, outputTokens };
}

function responseUsage(protocol: ProviderConfig['protocol'], data: JsonObject): { inputTokens: number; outputTokens: number } {
  if (protocol === 'openai-chat') return { inputTokens: usage(data.usage?.prompt_tokens), outputTokens: usage(data.usage?.completion_tokens) };
  if (protocol === 'gemini') return { inputTokens: usage(data.usageMetadata?.promptTokenCount), outputTokens: usage(data.usageMetadata?.candidatesTokenCount) + usage(data.usageMetadata?.thoughtsTokenCount) };
  return { inputTokens: usage(data.usage?.input_tokens) + usage(data.usage?.cache_creation_input_tokens) + usage(data.usage?.cache_read_input_tokens), outputTokens: usage(data.usage?.output_tokens) };
}

function requestSnapshot(config: ProviderConfig, wire: ReturnType<typeof requestBody>): ModelRequestSnapshot {
  const url = new URL(wire.url);
  for (const name of [...url.searchParams.keys()]) {
    if (credentialName(name) || /(?:key|token|secret|password|signature|credential|authorization|session|^sid$|^sig$|^jwt$)/i.test(name)) url.searchParams.set(name, '[REDACTED]');
  }
  return {
    protocol: config.protocol, model: redactKnown(config.model, config.apiKey), method: 'POST',
    url: redactKnown(url.toString(), config.apiKey),
    headers: Object.fromEntries(Object.entries(wire.headers).map(([name, value]) => [name, credentialName(name) ? '[REDACTED]' : redactKnown(value, config.apiKey)])),
    body: redactPayload(JSON.stringify(wire.body), config.apiKey), startedAt: new Date().toISOString(),
    timeoutMs: config.timeoutMs ?? MODEL_TIMEOUT_MS, stream: Boolean((wire.body as JsonObject).stream || wire.url.searchParams.get('alt') === 'sse'),
  };
}

/** Build a redacted, non-billable preview using exactly the same wire mapping. */
export function buildRequestSnapshot(config: ProviderConfig, request: ModelRequest, preview?: PreviewText): ModelRequestSnapshot {
  return requestSnapshot(config, continuationWire(config, request, preview));
}

async function readBody(response: Response, config: ProviderConfig, onTextDelta?: (text: string) => void, onActivity?: (event: ModelActivityEvent) => void, onContent?: () => void, writingTool: boolean | { name: string; field: string } = false): Promise<{ raw: string; bytes: number; incomplete: boolean; error?: 'limit' | 'read' }> {
  if (!response.body) return { raw: '', bytes: 0, incomplete: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const streaming = config.stream || response.headers.get('content-type')?.includes('text/event-stream');
  const detector = createStreamEndDetector(config.protocol);
  const decoder = new TextDecoder();
  const redactor = createSecretStreamRedactor(config.apiKey ? [config.apiKey] : [], text => onTextDelta?.(text));
  const emit = createStreamTextEmitter(config.protocol, text => redactor.feed(text), writingTool);
  const activities = createStreamActivityEmitter(config.protocol, event => onActivity?.(event));
  let pendingFrames = '';
  const dispatchFrames = (decoded: string) => {
    pendingFrames += decoded;
    let separator: RegExpExecArray | null;
    while ((separator = /\r\n\r\n|\n\n|\r\r/.exec(pendingFrames))) {
      const end = separator.index + separator[0].length;
      const frame = pendingFrames.slice(0, end); pendingFrames = pendingFrames.slice(end);
      // A network chunk can contain prose between several thought/tool frames.
      // Preserve frame order so activities anchor to prose already made visible.
      for (const fragment of streamFrameFragments(config.protocol, frame)) { activities.feed(fragment); emit(fragment); }
      if (detector(frame)) return true;
    }
    return false;
  };
  let length = 0;
  let error: 'limit' | 'read' | undefined;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      // Transport content includes reasoning, tools, heartbeat frames and partial
      // UTF-8/JSON fragments, even before any visible prose can be parsed.
      if (next.value.byteLength) onContent?.();
      const remaining = MAX_RESPONSE_BYTES - length;
      if (next.value.byteLength > remaining) {
        if (remaining) chunks.push(next.value.subarray(0, remaining));
        length = MAX_RESPONSE_BYTES;
        error = 'limit';
        try { await reader.cancel(); } catch { /* Keep bytes already received. */ }
        break;
      }
      chunks.push(next.value);
      length += next.value.byteLength;
      const decoded = decoder.decode(next.value, { stream: true });
      if (streaming && dispatchFrames(decoded)) {
        // End events are authoritative. Some gateways keep a finished SSE socket open.
        try { await reader.cancel(); } catch { /* All protocol events were received. */ }
        break;
      }
    }
  } catch { error ??= 'read'; }
  // Socket closure is not a thinking completion marker. Interrupted blocks
  // remain open for the job's failed/paused/cancelled state to settle them.
  finally {
    try { emit.finish(); redactor.finish(); }
    finally { reader.releaseLock(); }
  }
  return { raw: Buffer.concat(chunks, length).toString('utf8'), bytes: length, incomplete: Boolean(error), error };
}

function inspectBody(config: ProviderConfig, response: Response | undefined, body: Awaited<ReturnType<typeof readBody>>) {
  let data: JsonObject | undefined;
  let text = '';
  let tokens = { inputTokens: 0, outputTokens: 0 };
  let incomplete = body.incomplete;
  let streamError: string | undefined;
  // Non-throwing inspection only. Persist before strict parsing, finish-reason
  // checks, or schema validation can reject any portion of the response.
  try {
    const isStream = response?.headers.get('content-type')?.includes('text/event-stream') || /^\s*(?::|event:|data:)/.test(body.raw);
    if (isStream) {
      const parsed = parseModelStream(config.protocol, body.raw); data = parsed.data; incomplete ||= parsed.incomplete; streamError = parsed.error;
    } else { const parsed: unknown = JSON.parse(body.raw); if (object(parsed)) data = parsed; }
    if (data) { text = responseText(config.protocol, data); tokens = responseUsage(config.protocol, data); incomplete ||= outputIncomplete(config.protocol, data); }
  } catch { /* Invalid JSON is still captured verbatim, subject to redaction. */ }
  return { data, text, tokens, incomplete, streamError };
}

/** A single billable request. Failures never trigger automatic retries. */
async function sendModelRequest(config: ProviderConfig, request: ModelRequest, wire: ReturnType<typeof requestBody>, writingTurn?: ModelRequestSnapshot['writingTurn']): Promise<{ data: JsonObject; result: ModelResult }> {
  // Only the author's explicit output format separates auxiliary text. Never
  // guess whether unmarked upstream text is prose from its words or language.
  const clean = (text: string) => request.textFilter ? cleanDramatronText(text, request.textFilter) : text;
  let outputCallbackFailed = false;
  const publishOutput = (publish: () => void) => {
    if (outputCallbackFailed || request.signal?.aborted) return;
    try { publish(); } catch (error) { outputCallbackFailed = true; throw error; }
  };
  const textFilter = request.textFilter ? createDramatronTextFilter({
    // Flush each prose segment before the following auxiliary thought so its
    // author-side position is correct even when both arrive in one frame.
    onText: text => publishOutput(() => request.onTextDelta?.(text)),
    onThinking: event => publishOutput(() => {
      request.onActivity?.('text' in event ? { type: 'thinking', id: event.id, text: event.text, thinkingSource: 'preset' } : { type: 'thinking_done', id: event.id });
    }),
  }, request.textFilter) : undefined;
  const emitText = request.onTextDelta || textFilter && request.onActivity ? (text: string) => {
    if (textFilter) textFilter.feed(text); else request.onTextDelta?.(text);
  } : undefined;
  const rawOutputText = (data: JsonObject) => {
    let text = responseText(config.protocol, data);
    if (request.writingOutputMode === 'tool') {
      const calls = responseToolCalls(config.protocol, data);
      const output = calls.find(call => call.name === (request.responseCarrier?.name ?? WRITING_RESPONSE_NAME));
      if (output) {
        const carrier = partialWritingProse(typeof output.arguments === 'string' ? output.arguments : JSON.stringify(output.arguments) ?? '', request.responseCarrier?.field);
        if (carrier.length >= text.length) text = carrier;
      }
    }
    return text;
  };
  const snapshot = requestSnapshot(config, wire);
  if (writingTurn) snapshot.writingTurn = writingTurn;
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  let streamingResponse = snapshot.stream;
  let receivedContent = false;
  let captured = false;
  let capturedTokens = { inputTokens: 0, outputTokens: 0 };
  let response: Response | undefined;
  let received: Awaited<ReturnType<typeof readBody>> = { raw: '', bytes: 0, incomplete: false };
  let transport: ModelTransportDiagnostics['transport'] = 'http';
  let errorCode: string | undefined;
  const capture = () => {
    const inspection = inspectBody(config, response, received);
    if (inspection.data && request.structuredOutput?.mode === 'tool') inspection.text = submissionText(config.protocol, inspection.data, request.structuredOutput.name) ?? inspection.text;
    if (inspection.data && request.writingOutputMode === 'tool') inspection.text = rawOutputText(inspection.data);
    inspection.text = clean(inspection.text);
    capturedTokens = inspection.tokens;
    if (captured) return inspection;
    captured = true;
    let incomplete = inspection.incomplete || transport !== 'http';
    const bounded = (value: string) => {
      const bytes = Buffer.from(redactWirePayload(value, config.apiKey));
      if (bytes.length > MAX_RESPONSE_BYTES) { incomplete = true; return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, MAX_RESPONSE_BYTES), { stream: true }); }
      return bytes.toString('utf8');
    };
    const rawResponse = bounded(received.raw); const text = bounded(inspection.text);
    const responseHeaders: Record<string, string> = {};
    for (const name of ['content-type', 'content-length', 'request-id', 'x-request-id', 'x-goog-request-id', 'x-amzn-requestid', 'retry-after']) {
      const value = response?.headers.get(name);
      if (value !== null && value !== undefined) responseHeaders[name] = redactKnown(value, config.apiKey).slice(0, 500);
    }
    const metadataCode = (code: unknown): string | undefined => typeof code === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(code) ? redactKnown(code, config.apiKey) : undefined;
    const data = inspection.data;
    const finishReason = metadataCode(config.protocol === 'gemini' ? data?.candidates?.[0]?.finishReason : config.protocol === 'openai-chat' ? data?.choices?.[0]?.finish_reason : config.protocol === 'claude' ? data?.stop_reason : data?.status);
    const promptBlockReason = metadataCode(config.protocol === 'gemini' ? data?.promptFeedback?.blockReason : undefined);
    const refusal = config.protocol === 'openai-responses' && objects(data?.output).flatMap(item => objects(item.content)).some(part => part.type === 'refusal');
    const blocked = Boolean(promptBlockReason || ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'content_filter', 'refusal'].includes(finishReason ?? '') || data?.choices?.[0]?.message?.refusal || refusal);
    const validEndings = config.protocol === 'gemini' ? ['STOP', 'MAX_TOKENS'] : config.protocol === 'openai-chat' ? ['stop', 'length', 'tool_calls'] : config.protocol === 'claude' ? ['end_turn', 'stop_sequence', 'max_tokens', 'tool_use'] : ['completed', 'incomplete'];
    const rejectedEnding = Boolean(finishReason && !validEndings.includes(finishReason));
    const modelOutcome: ModelTransportDiagnostics['modelOutcome'] = !response ? undefined
      : !response.ok || data?.error || inspection.streamError ? 'error'
      : blocked ? 'blocked' : incomplete ? 'truncated'
      : rejectedEnding || (!data && received.raw.trim()) ? 'error' : text.trim() || (data && responseToolCalls(config.protocol, data).length) ? 'completed' : 'empty';
    const value: CapturedModelResponse = {
      rawResponse, text, ...inspection.tokens, ...(response ? { httpStatus: response.status } : {}), incomplete, request: snapshot,
      diagnostics: { elapsedMs: Math.max(0, Date.now() - started), responseBytes: received.bytes, responseHeaders, transport, ...(errorCode ? { errorCode } : {}), ...(modelOutcome ? { modelOutcome } : {}), ...(finishReason ? { finishReason } : {}), ...(promptBlockReason ? { promptBlockReason } : {}) },
    };
    try { request.onResponse?.(value); }
    catch { throw new Error('模型响应已收到，但保存原始输出失败；本次结果没有继续处理，请检查存储后重试。'); }
    return inspection;
  };
  const abort = () => controller.abort();
  request.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, snapshot.timeoutMs);
  timer.unref?.();
  try {
    try { request.onRequest?.(structuredClone(snapshot)); }
    catch { throw new Error('保存模型请求记录失败，本次请求未发送，请检查存储。'); }
    if (request.signal?.aborted) { transport = 'cancelled'; controller.abort(); throw new Error('模型请求已取消。'); }
    try {
      // Never forward credentials to a redirect target, including same-origin redirects.
      response = await providerFetch(wire.url, { method: 'POST', headers: wire.headers, body: JSON.stringify(wire.body), signal: controller.signal, redirect: 'error' }, { timeoutManagedBySignal: true });
    } catch (error) {
      transport = request.signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : 'network_error';
      const code = (error as { cause?: { code?: unknown }; code?: unknown })?.cause?.code ?? (error as { code?: unknown })?.code;
      if (typeof code === 'string' && /^(?:E[A-Z0-9_]{1,50}|UND_ERR_[A-Z0-9_]{1,40}|ABORT_ERR)$/.test(code)) errorCode = code;
      throw new Error('无法连接模型服务，请检查服务地址、网络和接口配置。');
    }
    streamingResponse ||= Boolean(response.headers.get('content-type')?.includes('text/event-stream'));
    received = await readBody(response, { ...config, stream: snapshot.stream }, response.ok ? emitText : undefined, response.ok ? request.onActivity : undefined, streamingResponse ? () => {
      receivedContent = true;
      if (!controller.signal.aborted) timer.refresh();
    } : undefined, request.writingOutputMode === 'tool' ? request.responseCarrier ?? true : false);
    transport = request.signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : received.error === 'read' ? 'interrupted' : 'http';
    const { data, tokens, streamError } = capture();
    if (data && response.ok && !request.signal?.aborted && !response.headers.get('content-type')?.includes('text/event-stream') && !/^\s*(?::|event:|data:)/.test(received.raw)) {
      emitResponseActivities(config.protocol, data, event => request.onActivity?.(event));
      // Preserve auxiliary thoughts before cleanup, including partial output
      // returned as JSON by a compatible gateway. This never executes tools.
      emitText?.(redactPayload(rawOutputText(data), config.apiKey));
    }
    if (received.error === 'limit') throw new ModelOutputError('模型响应超过 16 MiB，已保留收到的部分内容，请缩小本次生成范围。', tokens);
    if (received.error === 'read') throw new ModelOutputError('读取模型响应中断，已保留收到的部分内容，请检查网络连接。', tokens);
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? '请检查密钥及模型权限。'
        : response.status === 429 ? '请求过于频繁或额度不足，请稍后手动重试。'
        : response.status === 404 ? '请检查 API 前缀、接口协议与模型名称。'
        : '请检查模型服务后手动重试。';
      throw new Error(`模型服务请求失败（HTTP ${response.status}）。${hint}`);
    }
    if (streamError) throw new ModelOutputError(streamError, tokens);
    if (!data) throw new ModelOutputError('模型服务返回的不是有效 JSON 对象，请检查服务地址与接口协议。', { inputTokens: 0, outputTokens: 0 }, [{ path: '$', message: '服务响应必须是 JSON 对象；原始响应可供人工检查。' }]);
    try {
      if (responseToolCalls(config.protocol, data).length) {
        // Tool-only responses are complete turns, not empty novels. Validate the
        // provider's completion before executing any request from the model.
        const check = structuredClone(data);
        if (config.protocol === 'openai-chat') { check.choices[0].finish_reason = check.choices[0].finish_reason === 'tool_calls' ? 'stop' : check.choices[0].finish_reason; check.choices[0].message.content ||= '工具调用'; }
        else if (config.protocol === 'openai-responses') check.output.push({ type: 'message', content: [{ type: 'output_text', text: '工具调用' }] });
        else if (config.protocol === 'gemini') check.candidates[0].content.parts.push({ text: '工具调用' });
        else { check.stop_reason = check.stop_reason === 'tool_use' ? 'end_turn' : check.stop_reason; check.content.push({ type: 'text', text: '工具调用' }); }
        parseResult(config.protocol, check);
        const plain = responseText(config.protocol, data);
        const parsed = request.responseCarrier ? unpackResponseCarrier(responseToolCalls(config.protocol, data), request.responseCarrier) : undefined;
        const carrier = parsed ? parsed.prose : request.writingOutputMode === 'tool' ? unpackWritingResponse(responseToolCalls(config.protocol, data), (request.tools ?? []).map(tool => tool.name), Boolean(clean(plain).trim())).prose : plain;
        const text = clean(redactPayload(request.writingOutputMode === 'tool' && plain.length > carrier.length ? plain : carrier, config.apiKey));
        if (!text.trim() && request.writingOutputMode === 'tool' && !(parsed ?? unpackWritingResponse(responseToolCalls(config.protocol, data), (request.tools ?? []).map(tool => tool.name))).calls.length) throw new Error('清理辅助标签后没有正文或工具调用，已保留原始响应。');
        return { data, result: { text, ...responseUsage(config.protocol, data) } };
      }
      const result = parseResult(config.protocol, data, Boolean(request.resumeDraft || request.continuation));
      const text = clean(redactPayload(result.text, config.apiKey));
      if (!text.trim()) throw new Error('清理辅助标签后没有正文或任务结果，已保留原始响应。');
      return { data, result: { ...result, text } };
    }
    catch (error) {
      const message = error instanceof TypeError ? '模型响应结构不完整，请检查模型和接口协议是否匹配。' : (error as Error).message;
      throw new ModelOutputError(message, responseUsage(config.protocol, data));
    }
  } catch (error) {
    if (!captured) capture();
    const transportFailure = (message: string) => capturedTokens.inputTokens || capturedTokens.outputTokens ? new ModelOutputError(message, capturedTokens) : new Error(message);
    if (request.signal?.aborted) throw transportFailure('模型请求已取消。');
    if (timedOut) {
      const phase = streamingResponse ? receivedContent ? '流式响应空闲' : '等待首段响应内容' : '模型请求';
      throw transportFailure(`${phase}超时（${snapshot.timeoutMs / 1000} 秒），请检查模型服务后手动重试。`);
    }
    // Network/JSON diagnostics deliberately never include response bodies, URLs or keys.
    if (error instanceof TypeError) throw new Error('读取模型响应失败，请检查网络连接后手动重试。');
    throw error;
  } finally {
    try { textFilter?.finish(); }
    finally { clearTimeout(timer); request.signal?.removeEventListener('abort', abort); }
  }
}

function responseToolCalls(protocol: ProviderConfig['protocol'], data: JsonObject): ModelToolCall[] {
  if (protocol === 'openai-chat') return objects(data.choices?.[0]?.message?.tool_calls).map(call => ({ id: call.id, name: call.function?.name, arguments: call.function?.arguments }));
  if (protocol === 'openai-responses') return objects(data.output).filter(item => item.type === 'function_call').map(call => ({ id: call.call_id, name: call.name, arguments: call.arguments }));
  if (protocol === 'gemini') {
    const parts = objects(data.candidates?.[0]?.content?.parts).filter(part => object(part.functionCall));
    const usedIds = new Set(parts.map(part => part.functionCall.id));
    return parts.map((part, index) => {
      const { id, name, args } = part.functionCall;
      let callId = id;
      if (id == null || typeof id === 'string' && !id.trim()) {
        callId = `call_${index}`;
        while (usedIds.has(callId)) callId = `_${callId}`;
        usedIds.add(callId);
      }
      return { id: callId, name, arguments: args };
    });
  }
  return objects(data.content).filter(part => part.type === 'tool_use').map(call => ({ id: call.id, name: call.name, arguments: call.input }));
}

/** Keep the original argument string (including invalid/partial JSON) for author repair. */
function submissionText(protocol: ProviderConfig['protocol'], data: JsonObject, name: string): string | undefined {
  const calls = responseToolCalls(protocol, data);
  if (calls.length !== 1 || calls[0].name !== name) return undefined;
  return typeof calls[0].arguments === 'string' ? calls[0].arguments : JSON.stringify(calls[0].arguments);
}

const estimateTokens = (text: string) => Math.ceil([...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 127 ? 1.3 : 0.3), 0));

/** Same first-round estimate as the tool loop, including tool declarations and protocol framing. */
export function estimateModelRequestInputTokens(config: ProviderConfig, request: ModelRequest): number {
  return estimateTokens(JSON.stringify(continuationWire(config, request).body));
}

function continuationWire(config: ProviderConfig, request: ModelRequest, preview?: PreviewText): ReturnType<typeof requestBody> {
  const state = request.continuation;
  const turn = state ? state.turnPrompts : request.turnPrompts;
  if (state && (state.protocol !== config.protocol || state.model !== config.model)) throw new Error('等待选择的模型协议或型号已改变，请恢复原模型设置后继续。');
  const wire = requestBody(config, request, preview);
  if (state) {
    if (!object(state.body) || typeof state.text !== 'string' || !Number.isSafeInteger(state.round) || state.round < 1 || state.round > MAX_TOOL_ROUNDS || !Number.isSafeInteger(state.callCount) || state.callCount < 0 || state.callCount > MAX_TOOL_ROUNDS * 4 || ![state.inputTokens, state.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('保存的模型续接记录不完整，无法继续本次选择。');
    if (state.pending && (!object(state.pending.data) || !Array.isArray(state.pending.calls) || !Array.isArray(state.pending.results) || !Number.isSafeInteger(state.pending.nextIndex) || state.pending.nextIndex < 0 || state.pending.nextIndex > state.pending.calls.length || state.pending.results.length !== state.pending.nextIndex)) throw new Error('保存的工具续接记录不完整，无法继续本次选择。');
    wire.body = structuredClone(state.body) as typeof wire.body;
    if (!state.pending) appendToolResultReview(config.protocol, wire.body, turn?.review);
  }
  const fragment = interruptedFragment(request);
  for (const key of turn?.order ?? ['recovered', 'resume', 'budget']) {
    if (key === 'recovered' && request.recoveredToolResults?.length) appendUserText(config.protocol, wire.body, renderRule(turn?.recovered ?? runtimeRules.recovered.content, { returnedTools: JSON.stringify(request.recoveredToolResults) }));
    if (key === 'resume' && fragment) appendUserText(config.protocol, wire.body, renderRule(turn?.resume ?? runtimeRules.resume.content, { savedDraft: fragment }));
    if (key === 'budget' && request.chapterBudget) updateChapterBudget(config, wire.body, request.resumeDraft ?? state?.text ?? '', request.chapterBudget.targetWords, turn?.budget, preview?.budget);
  }
  return wire;
}

function interruptedFragment(request: ModelRequest): string {
  const draft = request.resumeDraft;
  if (!draft || request.continuation?.pending) return '';
  const previous = request.continuation?.text;
  return previous && draft.startsWith(previous) ? draft.slice(previous.length) : draft;
}

function appendUserText(protocol: ProviderConfig['protocol'], body: JsonObject, text: string) {
  if (!text.trim()) return;
  if (protocol === 'openai-chat') body.messages.push({ role: 'user', content: text });
  else if (protocol === 'openai-responses') {
    if (typeof body.input === 'string') body.input = [{ role: 'user', content: body.input }];
    body.input.push({ role: 'user', content: text });
  } else if (protocol === 'gemini') {
    const last = body.contents.at(-1);
    if (last?.role === 'user') last.parts.push({ text });
    else body.contents.push({ role: 'user', parts: [{ text }] });
  } else {
    const last = body.messages.at(-1);
    if (last?.role === 'user') {
      if (typeof last.content === 'string') last.content = [{ type: 'text', text: last.content }];
      last.content.push({ type: 'text', text });
    } else body.messages.push({ role: 'user', content: [{ type: 'text', text }] });
  }
}

/** Withhold a possible verbatim echo until it matches in full or starts to differ. */
function skipDraftEcho(fragment: string, emit: (text: string) => void) {
  let matched = 0;
  let checking = Boolean(fragment);
  return {
    feed(chunk: string) {
      if (!checking) { emit(chunk); return; }
      const count = Math.min(chunk.length, fragment.length - matched);
      if (!fragment.startsWith(chunk.slice(0, count), matched)) {
        checking = false;
        emit(fragment.slice(0, matched) + chunk);
      } else {
        matched += count;
        if (matched === fragment.length) { checking = false; if (chunk.length > count) emit(chunk.slice(count)); }
      }
    },
    finish() { if (checking && matched) emit(fragment.slice(0, matched)); },
  };
}

const CHAPTER_BUDGET_MESSAGE = '[ai-novel:rpg-chapter-budget]\n';

/** Reassess fresh results without rewriting signed model content or tool outputs. */
function appendToolResultReview(protocol: ProviderConfig['protocol'], body: JsonObject, instruction = TOOL_RESULT_REVIEW_INSTRUCTION): void {
  if (!instruction.trim()) return;
  if (protocol === 'openai-chat') {
    if (body.messages.at(-1)?.role === 'tool') body.messages.push({ role: 'user', content: instruction });
  } else if (protocol === 'openai-responses') {
    if (body.input.at(-1)?.type === 'function_call_output') body.input.push({ role: 'user', content: instruction });
  } else if (protocol === 'gemini') {
    const last = body.contents.at(-1);
    if (last?.role === 'user' && last.parts.some((part: JsonObject) => part.functionResponse) && !last.parts.some((part: JsonObject) => part.text === instruction)) last.parts.push({ text: instruction });
  } else {
    const last = body.messages.at(-1);
    if (last?.role === 'user' && Array.isArray(last.content) && last.content.some((part: JsonObject) => part.type === 'tool_result') && !last.content.some((part: JsonObject) => part.type === 'text' && part.text === instruction)) last.content.push({ type: 'text', text: instruction });
  }
}
const isChapterBudgetMessage = (value: unknown): boolean => typeof value === 'string' && value.startsWith(CHAPTER_BUDGET_MESSAGE);

/** Refresh only our own reminder, leaving original conversation and signatures intact. */
function updateChapterBudget(config: ProviderConfig, body: JsonObject, text: string, targetWords: number, template?: string, previewText?: (text: string) => string): void {
  const budget = chapterBudgetInstruction(text, targetWords, template);
  if (!budget.trim()) return;
  const instruction = CHAPTER_BUDGET_MESSAGE + (previewText?.(budget) ?? budget);
  if (config.protocol === 'openai-chat') {
    body.messages = body.messages.filter((message: JsonObject) => !(message.role === 'system' && isChapterBudgetMessage(message.content)));
    body.messages.push({ role: 'system', content: instruction });
  } else if (config.protocol === 'openai-responses') {
    if (typeof body.input === 'string') body.input = [{ role: 'user', content: body.input }];
    body.input = body.input.filter((message: JsonObject) => !(message.role === 'system' && isChapterBudgetMessage(message.content)));
    body.input.push({ role: 'system', content: instruction });
  } else if (config.protocol === 'gemini') {
    body.contents = body.contents.map((message: JsonObject) => message.role === 'user' ? { ...message, parts: message.parts.filter((part: JsonObject) => !isChapterBudgetMessage(part.text)) } : message)
      .filter((message: JsonObject) => message.role !== 'user' || message.parts.length);
    appendUserText(config.protocol, body, instruction);
  } else {
    body.messages = body.messages.map((message: JsonObject) => message.role === 'user' && Array.isArray(message.content) ? { ...message, content: message.content.filter((part: JsonObject) => !(part.type === 'text' && isChapterBudgetMessage(part.text))) } : message)
      .filter((message: JsonObject) => message.role !== 'user' || !Array.isArray(message.content) || message.content.length);
    appendUserText(config.protocol, body, instruction);
  }
}

/** Redact whole normalized events, including credential fields inside tool objects and thought JSON. */
function activityEmitter(config: ProviderConfig, request: ModelRequest, round: number): (event: ModelActivityEvent) => void {
  const thoughts = new Map<string, { raw: string; published: string; thinkingSource?: ThinkingSource }>();
  const keys = config.apiKey ? [config.apiKey] : [];
  const variants = [...new Set(keys.flatMap(key => [key, key.trim(), JSON.stringify(key).slice(1, -1), encodeURIComponent(key)]).filter(Boolean))];
  const deliver = (event: ModelActivityEvent) => { if (request.onActivity) request.onActivity(JSON.parse(redactModelPayload(JSON.stringify({ ...event, id: `round-${round + 1}:${event.id}` }), keys)) as ModelActivityEvent); };
  const flush = (id: string, finished = false) => {
    const thought = thoughts.get(id); if (!thought) return;
    let safe = JSON.parse(redactModelPayload(JSON.stringify({ type: 'thinking', id, text: thought.raw }), keys)).text as string;
    let keep = 0;
    // A prose boundary may end this thought before another block continues the
    // credential. Do not release its withheld prefix when closing the block.
    for (const variant of variants) for (let length = Math.min(variant.length - 1, safe.length); length > keep; length--) if (safe.endsWith(variant.slice(0, length))) { keep = length; break; }
    if (finished && keep) safe = safe.slice(0, -keep) + '[REDACTED]';
    let end = safe.length - (finished ? 0 : keep);
    // An unfinished JSON thought may contain another JSON document in a string;
    // wait until recursive field redaction can inspect the complete document.
    if (!finished) { const jsonStart = safe.search(/[\[{]\s*"/); if (jsonStart >= 0) { try { JSON.parse(thought.raw.slice(jsonStart)); } catch { end = Math.min(end, jsonStart); } } }
    if (safe.startsWith(thought.published) && end > thought.published.length) {
      deliver({ type: 'thinking', id, text: safe.slice(thought.published.length, end), ...(thought.thinkingSource ? { thinkingSource: thought.thinkingSource } : {}) }); thought.published = safe.slice(0, end);
    }
  };
  return event => {
    if (!request.onActivity) return;
    if (event.type === 'thinking') { const thought = thoughts.get(event.id) ?? { raw: '', published: '', thinkingSource: event.thinkingSource }; thought.raw += event.text; thoughts.set(event.id, thought); flush(event.id); }
    else if (event.type === 'thinking_done') { flush(event.id, true); deliver(event); thoughts.delete(event.id); }
    else deliver(event);
  };
}

/** Explicit tool continuations are new turns; failed billable requests are never retried. */
export async function generateText(config: ProviderConfig, request: ModelRequest): Promise<ModelResult> {
  // A saved RPG conversation keeps its original transport even after preset edits.
  if (request.continuation) request = { ...request, writingOutputMode: request.continuation.writingOutputMode ?? 'text', turnPrompts: request.continuation.turnPrompts, textFilter: request.continuation.textFilter, responseCarrier: request.continuation.responseCarrier, messageTransform: request.continuation.messageTransform };
  const wire = continuationWire(config, request);
  const body = wire.body as JsonObject;
  const tools = request.tools ?? [];
  const maxRounds = Number.isSafeInteger(request.maxToolRounds) && request.maxToolRounds! > 0 ? Math.min(MAX_TOOL_ROUNDS, request.maxToolRounds!) : 6;
  const saved = request.continuation;
  const tokens = { inputTokens: saved?.inputTokens ?? 0, outputTokens: saved?.outputTokens ?? 0 };
  let text = request.resumeDraft ?? saved?.text ?? '';
  let echo = interruptedFragment(request);
  let callCount = saved?.callCount ?? 0;
  let round = saved?.round ?? 0;
  let usageEstimated = saved?.usageEstimated ?? false;
  let refreshBudget = false;
  let pending = saved?.pending ? structuredClone(saved.pending) : undefined;
  const complete = (): ModelResult => ({ text: request.resumeDraft || saved ? text : text.trim(), ...tokens, ...(usageEstimated ? { usageEstimated: true } : {}) });
  const chapterComplete = () => Boolean(request.chapterBudget && chapterBudgetReached(text, request.chapterBudget.targetWords));
  const checkpoint = async () => {
    if (request.onContinuation) await request.onContinuation(structuredClone({ protocol: config.protocol, model: config.model, body, text, ...tokens, round, callCount, ...(request.turnPrompts ? { turnPrompts: request.turnPrompts } : {}), ...(request.extensionLoads ? { extensionLoads: request.extensionLoads } : {}), ...(request.writingOutputMode ? { writingOutputMode: request.writingOutputMode } : {}), ...(request.responseCarrier ? { responseCarrier: request.responseCarrier } : {}), ...(request.messageTransform ? { messageTransform: request.messageTransform } : {}), ...(request.textFilter ? { textFilter: request.textFilter } : {}), ...(usageEstimated ? { usageEstimated: true } : {}), ...(pending ? { pending } : {}) } satisfies ModelToolContinuation));
  };
  try {
    while (round < maxRounds || pending) {
      if (request.signal?.aborted) throw new Error('模型请求已取消。');
      if (!pending) {
        if (refreshBudget && request.chapterBudget) updateChapterBudget(config, body, text, request.chapterBudget.targetWords, request.turnPrompts?.budget);
        if (tools.length || request.writingOutputMode === 'tool') {
          // Each request reserves its complete output allowance; historical usage
          // never reduces that allowance, including after a human decision.
          const inputEstimate = estimateTokens(JSON.stringify(body));
          const reserved = config.protocol === 'gemini' ? body.generationConfig.maxOutputTokens : config.protocol === 'openai-responses' ? body.max_output_tokens : body.max_completion_tokens ?? body.max_tokens;
          if (inputEstimate + reserved > config.contextTokens) throw new Error(`写作上下文预计需要 ${inputEstimate} 个输入 token，加上 ${reserved} 个输出 token，超过 ${config.contextTokens} 的上下文上限；请减少检索内容、提高上下文上限或确认压缩剧情摘要。`);
        }
        const emitActivity = activityEmitter(config, request, round);
        let publicThought = false;
        const echoFilter = echo && request.onTextDelta ? skipDraftEcho(echo, request.onTextDelta) : undefined;
        const writingTurn = round > 0 && request.onTextDelta && !request.chapterBudget ? {
          providerId: config.id, round, callCount, proseLength: text.length, ...(request.extensionLoads ? { extensionLoads: { ...request.extensionLoads } } : {}),
        } : undefined;
        const { data, result } = await sendModelRequest(config, { ...request, onTextDelta: echoFilter?.feed ?? request.onTextDelta, onActivity: request.onActivity ? event => {
          if (event.type === 'thinking' && event.thinkingSource !== 'preset' && event.text.trim()) publicThought = true;
          emitActivity(event);
        } : undefined }, wire, writingTurn).finally(() => { if (!request.signal?.aborted) echoFilter?.finish(); });
        // A Gemini tool continuation can bill native thinking without returning
        // any summary. Record the reported usage, never invented thought text.
        const thinkingTokens = config.protocol === 'gemini' ? data.usageMetadata?.thoughtsTokenCount : undefined;
        if (!publicThought && Number.isSafeInteger(thinkingTokens) && thinkingTokens > 0) emitActivity({ type: 'thinking_usage', id: 'gemini:usage', thinkingTokens, afterTools: round > 0 });
        const inputTokens = request.onContinuation && !result.inputTokens ? estimateTokens(JSON.stringify(body)) : result.inputTokens;
        const outputTokens = request.onContinuation && !result.outputTokens ? estimateTokens(JSON.stringify(data)) : result.outputTokens;
        if (request.onContinuation && (!result.inputTokens || !result.outputTokens)) usageEstimated = true;
        tokens.inputTokens += inputTokens; tokens.outputTokens += outputTokens;
        text += echo && result.text.startsWith(echo) ? result.text.slice(echo.length) : result.text;
        if (result.text) echo = '';
        round++;
        const nativeCalls = responseToolCalls(config.protocol, data);
        const calls = request.responseCarrier ? unpackResponseCarrier(nativeCalls, request.responseCarrier).calls : request.writingOutputMode === 'tool' && nativeCalls.length ? unpackWritingResponse(nativeCalls, tools.map(tool => tool.name), Boolean(result.text.trim())).calls : nativeCalls;
        if (!calls.length) {
          if (request.resumeDraft && !text.slice(request.resumeDraft.length).trim()) throw new Error('模型没有续写新的正文，草稿已保留。');
          return complete();
        }
        if (request.finalTurnOnly) text = '';
        callCount += calls.length;
        if ((round === maxRounds && !chapterComplete()) || callCount > maxRounds * 4) throw new Error('模型检索次数超过上限，请缩小本次写作范围后手动重试。');
        pending = { data, calls, results: [], nextIndex: 0 };
        // Persist the full response, signatures and billed usage before any tool
        // can pause or change the story. Completed tools are saved separately.
        await checkpoint();
      }
      const emitActivity = activityEmitter(config, request, round - 1);
      const { calls, results } = pending;
      const data = pending.data as JsonObject;
      for (let index = pending.nextIndex; index < calls.length; index++) {
        if (request.signal?.aborted) throw new Error('模型请求已取消。');
        const call = calls[index];
        const tool = tools.find(value => value.name === call.name);
        if (!tool || typeof call.name !== 'string' || typeof call.id !== 'string' || !call.id) throw new Error('模型请求了未提供的资料检索工具。');
        let args: unknown;
        try { args = parseToolArguments(call.arguments); }
        catch { throw new Error('模型返回的工具参数不是有效 JSON。'); }
        if (!object(args)) throw new Error('资料检索工具参数必须是 JSON 对象。');
        const activityId = `tool:${index}:${call.id}`;
        emitActivity({ type: 'tool_call', id: activityId, name: call.name, arguments: args });
        let output: string;
        try {
          output = JSON.stringify(await tool.execute(args)) ?? 'null';
          if (request.signal?.aborted) throw new Error('模型请求已取消。');
        } catch (error) {
          if (!(error instanceof ModelInteractionPause) && !(error instanceof ModelChapterComplete)) emitActivity({ type: 'tool_result', id: activityId, name: call.name, error: error instanceof Error ? error.message : '资料检索失败。' });
          throw error;
        }
        results.push({ call, output }); pending.nextIndex = index + 1;
        await checkpoint();
        const result: unknown = JSON.parse(output);
        const error = object(result) && typeof result.error === 'string' && result.error.trim() ? result.error : undefined;
        emitActivity({ type: 'tool_result', id: activityId, name: call.name, result, ...(error ? { error } : {}) });
      }
      const wireResults = request.responseCarrier ? [...results, ...unpackResponseCarrier(responseToolCalls(config.protocol, data), request.responseCarrier).carriers.map(call => ({ call, output: JSON.stringify({ received: true }) }))] : request.writingOutputMode === 'tool' ? [{ call: responseToolCalls(config.protocol, data)[0], output: JSON.stringify({ toolResults: results.map(({ call, output }) => ({ id: call.id, name: call.name, result: JSON.parse(output) })) }) }] : results;
      if (config.protocol === 'openai-chat') {
        body.messages.push({ role: 'assistant', ...data.choices[0].message });
        body.messages.push(...wireResults.map(({ call, output }) => ({ role: 'tool', tool_call_id: call.id, content: output })));
      } else if (config.protocol === 'openai-responses') {
        if (typeof body.input === 'string') body.input = [{ role: 'user', content: body.input }];
        body.input.push(...objects(data.output).filter(item => item.type !== 'message' || objects(item.content).some(part => typeof part.text === 'string' && part.text)));
        body.input.push(...wireResults.map(({ call, output }) => ({ type: 'function_call_output', call_id: call.id, output })));
      } else if (config.protocol === 'gemini') {
        const candidate = data.candidates[0];
        const parts = candidate.historyParts ?? candidate.content.parts;
        const suppliedIds = new Set(objects(parts).filter(part => object(part.functionCall)).map(part => part.functionCall.id));
        body.contents.push({ role: 'model', parts });
        body.contents.push({ role: 'user', parts: wireResults.map(({ call, output }) => ({ functionResponse: { name: call.name, ...(suppliedIds.has(call.id) ? { id: call.id } : {}), response: { result: JSON.parse(output) } } })) });
      } else {
        body.messages.push({ role: 'assistant', content: data.content });
        body.messages.push({ role: 'user', content: wireResults.map(({ call, output }) => ({ type: 'tool_result', tool_use_id: call.id, content: output })) });
      }
      appendToolResultReview(config.protocol, body, request.turnPrompts?.review);
      refreshBudget = true;
      pending = undefined;
      await checkpoint();
      if (chapterComplete() && round > (saved?.round ?? 0)) return complete();
    }
    throw new Error('模型未在资料检索后完成正文。');
  } catch (error) {
    if (error instanceof ModelChapterComplete) return complete();
    if (error instanceof ModelInteractionPause) {
      error.inputTokens = tokens.inputTokens; error.outputTokens = tokens.outputTokens;
      if (usageEstimated) error.usageEstimated = true;
      throw error;
    }
    const current = error instanceof ModelOutputError ? error : undefined;
    if (tokens.inputTokens || tokens.outputTokens) throw new ModelOutputError((error as Error).message, { inputTokens: tokens.inputTokens + (current?.inputTokens ?? 0), outputTokens: tokens.outputTokens + (current?.outputTokens ?? 0) }, current?.issues);
    throw error;
  }
}

const stripFence = (text: string) => text.replace(/^\s*```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i, '$1').trim();
const noUsage = { inputTokens: 0, outputTokens: 0 };

/** Remove only a trailing separator after an existing value, never inside strings. */
function withoutTrailingCommas(text: string): string {
  const removals: number[] = [];
  let inString = false; let previous = '';
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (character === '\\') index++;
      else if (character === '"') { inString = false; previous = '"'; }
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (/\s/.test(character)) continue;
    if (character === ',' && /["}\]0-9el]/.test(previous)) {
      let next = index + 1; while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === '}' || text[next] === ']') removals.push(index);
    }
    previous = character;
  }
  if (!removals.length) return text;
  const parts: string[] = []; let start = 0;
  for (const index of removals) { parts.push(text.slice(start, index)); start = index + 1; }
  parts.push(text.slice(start)); return parts.join('');
}

function jsonCandidate(text: string): string {
  const raw = text.replace(/^\uFEFF/, '').trim();
  const repaired = withoutTrailingCommas(raw);
  try { JSON.parse(repaired); return repaired; } catch { /* A complete single document may be inside a code fence. */ }
  const simpleFence = stripFence(raw);
  if (simpleFence !== raw) {
    const simpleRepaired = withoutTrailingCommas(simpleFence);
    try { JSON.parse(simpleRepaired); return simpleRepaired; } catch { /* Continue to ambiguity checks below. */ }
  }
  // Only explicit, complete JSON code fences may have surrounding commentary.
  // Never grab text greedily between the first '{' and final '}'.
  const fences = [...raw.matchAll(/^[\t ]*```([^\r\n`]*)\r?\n([\s\S]*?)^[\t ]*```[\t ]*(?=\r?$)/gm)];
  const fenceMarkers = [...raw.matchAll(/^[\t ]*```[^\r\n]*$/gm)];
  const reject = (detail: string): never => { throw new ModelOutputError('资料整理结果包含不明确的 JSON 内容，请保留唯一一份完整结果后重新验证。', noUsage, [{ path: '$', message: detail }]); };
  if (fences.length > 1 || fenceMarkers.length > 2) reject('发现多个代码块，不能确定哪一份是最终结果。');
  if (!fences.length) return raw;
  const fence = fences[0];
  if (!['', 'json'].includes(fence[1].trim().toLowerCase())) reject('代码块必须标记为 json 或不标记语言。');
  const prefix = raw.slice(0, fence.index).trim();
  const suffix = raw.slice(fence.index! + fence[0].length).trim();
  if (prefix.length + suffix.length > 512) reject('代码块之外的说明超过 512 字符，请只保留 JSON 结果。');
  if (/[{}\[\]`]/.test(prefix + suffix)) reject('代码块之外还有对象、数组或代码标记，无法唯一确定最终结果。');
  return withoutTrailingCommas(fence[2].trim());
}

function envelopeProtocol(value: JsonObject): ProviderConfig['protocol'] | undefined {
  if (Array.isArray(value.candidates) && (value.candidates.length === 0 || value.candidates.some((candidate: unknown) => object(candidate) && ('content' in candidate || 'finishReason' in candidate)))) return 'gemini';
  if (Array.isArray(value.choices) && (value.choices.length === 0 || value.choices.some((choice: unknown) => object(choice) && ('message' in choice || 'finish_reason' in choice)))) return 'openai-chat';
  if (Array.isArray(value.output) && (value.object === 'response' || 'status' in value || value.output.some((item: unknown) => object(item) && ['message', 'reasoning'].includes(item.type)))) return 'openai-responses';
  if (Array.isArray(value.content) && (value.type === 'message' || 'stop_reason' in value)) return 'claude';
  if (object(value.promptFeedback) && value.promptFeedback.blockReason) return 'gemini';
  if (value.object === 'response') return 'openai-responses';
  if (value.type === 'error' && object(value.error)) return 'claude';
  if (object(value.error) && typeof value.error.message === 'string' && ('code' in value.error || 'type' in value.error || 'status' in value.error)) return 'openai-responses';
  return undefined;
}

/** Accept provider envelopes pasted by a user; ordinary prose is left unchanged. */
export function unwrapModelOutput(text: string): string {
  let current = text;
  for (let depth = 0; depth < 4; depth++) {
    let parsed: unknown;
    try { parsed = JSON.parse(jsonCandidate(current)); } catch { return current; }
    if (!object(parsed)) return current;
    const protocol = envelopeProtocol(parsed);
    if (!protocol) return current;
    const inner = submissionText(protocol, parsed, EXTRACTION_SUBMISSION_NAME) ?? responseText(protocol, parsed);
    if (!inner.trim()) throw new ModelOutputError('粘贴的模型响应没有可用正文，请粘贴包含文本输出的响应或直接填写正文。', noUsage, [{ path: '$', message: '识别到了模型服务响应，但其中没有文本输出。' }]);
    current = inner;
  }
  throw new ModelOutputError('粘贴内容嵌套了过多层模型响应，请直接填写模型输出的正文。', noUsage, [{ path: '$', message: '模型响应嵌套超过四层。' }]);
}

/** Shared by automatic extraction and human-edited/pasted provider responses. */
export function parseStructuredText<T>(text: string, validate: (value: unknown) => T): T {
  const raw = jsonCandidate(unwrapModelOutput(jsonCandidate(text)));
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch (error) {
    const match = error instanceof Error ? error.message.match(/position (\d+)/i) : undefined;
    const position = match ? Number(match[1]) : undefined;
    const line = position === undefined ? undefined : raw.slice(0, position).split('\n').length;
    const detail = position === undefined ? 'JSON 语法不完整或含有无效字符，请检查引号、逗号及括号。' : `JSON 在第 ${line} 行附近存在语法错误（字符位置 ${position}），请检查引号、逗号及括号。`;
    throw new ModelOutputError('资料整理结果不是有效 JSON，请检查原始输出并修正。', noUsage, [{ path: '$', message: detail }]);
  }
  if (!object(value)) throw new ModelOutputError('资料整理结果的顶层必须是 JSON 对象。', noUsage, [{ path: '$', message: `顶层应为对象，实际为${value === null ? ' null' : Array.isArray(value) ? '数组' : typeof value === 'string' ? '字符串' : typeof value === 'number' ? '数字' : '布尔值'}。` }]);
  try { return validate(value); }
  catch (error) {
    if (error instanceof ModelOutputError) throw error;
    const issues = error instanceof ZodError ? error.issues.slice(0, 100).map(issue => ({ path: issue.path.length ? issue.path.map(String).join('.').slice(0, 300) : '$', message: redactPayload(issue.message).slice(0, 500) })) : [{ path: '$', message: '内容未通过格式、引用或关联检查，请检查标记字段及原文依据。' }];
    throw new ModelOutputError('资料整理结果未通过格式、引用或关联检查，请修正后重新验证。', noUsage, issues);
  }
}

/** Normalize before budgeting; repeated normalization never duplicates the output constraint. */
export function structuredRequest(request: ModelRequest): ModelRequest {
  if (request.compiledInstructions) return request;
  const instruction = request.structuredOutput?.mode === 'tool' ? EXTRACTION_TOOL_INSTRUCTION : request.responseCarrier ? carrierInstruction(request.responseCarrier, true) : request.writingOutputMode === 'tool' ? TOOL_JSON_INSTRUCTION : STRUCTURED_OUTPUT_INSTRUCTION;
  if (request.messages?.length) {
    if (request.messages.some(message => message.role === 'system' && message.content.includes(instruction))) return request;
    return { ...request, messages: [...request.messages, { role: 'system', content: instruction }] };
  }
  return request.system.includes(instruction) ? request : { ...request, system: `${request.system}\n\n${instruction}` };
}

async function generateSubmission(config: ProviderConfig, request: ModelRequest): Promise<ModelResult> {
  const { data, result } = await sendModelRequest(config, request, requestBody(config, request));
  const calls = responseToolCalls(config.protocol, data);
  const fail = (message: string): never => { throw new ModelOutputError(message, result, [{ path: '$', message }]); };
  if (calls.length !== 1 || calls[0].name !== request.structuredOutput!.name) fail('资料提取必须且只能调用一次指定的提交工具；普通文本、其他工具或多次调用均不能作为结果。');
  const text = submissionText(config.protocol, data, request.structuredOutput!.name);
  let args: unknown;
  try { args = text === undefined ? undefined : JSON.parse(text); }
  catch { fail('资料提交工具参数不是有效 JSON，已保留输出供修正。'); }
  if (!object(args)) fail('资料提交工具参数必须是 JSON 对象。');
  if (request.signal?.aborted) fail('模型请求已取消。');
  return { ...result, text: redactPayload(text!, config.apiKey) };
}

export async function generateStructured<T>(config: ProviderConfig, request: ModelRequest, validate: (value: unknown) => T): Promise<{ value: T; inputTokens: number; outputTokens: number }> {
  const normalized = structuredRequest(request);
  const result = normalized.structuredOutput?.mode === 'tool' ? await generateSubmission(config, normalized) : await generateText(config, normalized);
  try { return { value: parseStructuredText(result.text, validate), inputTokens: result.inputTokens, outputTokens: result.outputTokens }; }
  catch (error) {
    if (error instanceof ModelOutputError) throw new ModelOutputError(redactPayload(error.message, config.apiKey), result, error.issues?.map(issue => ({ ...issue, path: redactPayload(issue.path, config.apiKey), message: redactPayload(issue.message, config.apiKey), ...(issue.quote !== undefined ? { quote: redactPayload(issue.quote, config.apiKey) } : {}), ...(issue.sourceText !== undefined ? { sourceText: redactPayload(issue.sourceText, config.apiKey) } : {}) })));
    throw new ModelOutputError('资料整理结果未通过格式、引用或关联检查，请修正后重新验证。', result);
  }
}
