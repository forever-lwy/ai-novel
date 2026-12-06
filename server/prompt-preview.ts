import { randomUUID } from 'node:crypto';
import type { PromptAssemblyTrace, PromptOrigin, PromptPreviewResult, PromptSourceSpan } from '../shared/prompt-runtime.js';
import type { PromptMessage, ProviderProtocol, TurnPromptKey } from '../shared/types.js';
import { redactModelPayload } from './providers.js';

type Piece = { origin: number; text: string };
const interfaceOrigin = (name: string): PromptOrigin => ({ scope: 'interface', name });

/** A preview-only projection passes opaque references through the same protocol builders.
 * The actual request stays unmarked. The client receives offsets into its redacted text. */
export class PromptPreviewTrace implements PromptAssemblyTrace {
  readonly origins: PromptOrigin[] = [];
  private readonly ids = new Map<string, number>();
  private readonly pieces = new Map<PromptMessage, Piece[]>();
  private readonly turns = new Map<TurnPromptKey, PromptOrigin>();
  private readonly prefix = 'novelPreview' + randomUUID().replaceAll('-', '') + '_';
  private readonly tokens: Piece[] = [];

  private id(source: PromptOrigin) {
    const key = JSON.stringify(source);
    const found = this.ids.get(key);
    if (found !== undefined) return found;
    const id = this.origins.push(source) - 1;
    this.ids.set(key, id);
    return id;
  }
  message(target: PromptMessage, text: string, source: PromptOrigin) {
    const pieces = this.pieces.get(target) ?? [];
    pieces.push({ origin: this.id(source), text }); this.pieces.set(target, pieces);
  }
  turn(key: TurnPromptKey, source: PromptOrigin) { this.turns.set(key, source); }

  private token(text: string, origin: number): string {
    const core = text.trim();
    if (!core) return text;
    const start = text.indexOf(core);
    const index = this.tokens.push({ text: core, origin }) - 1;
    return text.slice(0, start) + this.prefix + index + '_' + text.slice(start + core.length);
  }
  mark = (text: string, source: PromptOrigin) => this.token(text, this.id(source));
  wire = {
    message: (message: PromptMessage, text: string) => {
      const pieces = this.pieces.get(message);
      if (!pieces?.length) return text;
      // Archive guide trimming and Reborn dialogue splitting operate on individual source blocks.
      if (pieces.length === 1) return this.token(text, pieces[0].origin);
      return pieces.map(piece => this.token(piece.text, piece.origin)).join('\n\n');
    },
    budget: (text: string) => this.mark(text, this.turns.get('budget') ?? interfaceOrigin('RPG 字数提醒')),
  };

  spans(marked: string, actual: string, fallback: string, json = false): PromptSourceSpan[] {
    const fallbackId = this.id(interfaceOrigin(fallback));
    const parts: Piece[] = [];
    const append = (text: string, origin: number) => { if (text) parts.push({ text, origin }); };
    const expand = (text: string, origin: number, insideJson: boolean, nested: boolean) => {
      let from = 0;
      const literal = (value: string) => append(insideJson && nested ? JSON.stringify(value).slice(1, -1) : value, origin);
      for (const match of text.matchAll(new RegExp(this.prefix + '(\\d+)_', 'g'))) {
        const token = this.tokens[Number(match[1])];
        if (!token) continue;
        literal(text.slice(from, match.index)); expand(token.text, token.origin, insideJson, true);
        from = match.index! + match[0].length;
      }
      literal(text.slice(from));
    };
    expand(marked, fallbackId, json, false);
    if (parts.map(p => p.text).join('') !== actual) {
      // Redaction can change lengths, including inside serialized author material.
      for (const part of parts) part.text = redactModelPayload(part.text);
      if (parts.map(p => p.text).join('') !== actual) {
        const used = [...new Set(parts.filter(p => p.text.trim() && p.origin !== fallbackId).map(p => p.origin))];
        const origin = used.length === 1 ? used[0] : this.id(interfaceOrigin('接口脱敏' + (used.length ? ' · ' + used.map(id => this.origins[id].name).join('、') : '')));
        return actual ? [{ origin, length: actual.length }] : [];
      }
    }
    const spans: PromptSourceSpan[] = [];
    let whitespace = 0;
    for (const part of parts) {
      if (!part.text.trim()) { whitespace += part.text.length; continue; }
      const last = spans.at(-1);
      if (last) last.length += whitespace;
      const length = part.text.length + (last ? 0 : whitespace);
      if (last?.origin === part.origin) last.length += length;
      else spans.push({ origin: part.origin, length });
      whitespace = 0;
    }
    if (whitespace && spans.length) spans[spans.length - 1].length += whitespace;
    else if (whitespace) spans.push({ origin: fallbackId, length: whitespace });
    return spans;
  }
}

/** Decode the actual and attribution-only bodies identically, including merged system messages. */
export function previewFields(body: string, protocol: ProviderProtocol): Pick<PromptPreviewResult, 'messages' | 'tools'> {
  const native = JSON.parse(body);
  const messages = protocol === 'openai-chat' ? native.messages : protocol === 'openai-responses' ? native.input : protocol === 'gemini'
    ? [...(native.systemInstruction ? [{ role: 'system', content: native.systemInstruction.parts.map((p: { text: string }) => p.text).join('\n\n') }] : []),
      ...native.contents.map((m: { role: string; parts: { text: string }[] }) => ({ role: m.role === 'model' ? 'assistant' : 'user', content: m.parts.map(p => p.text).join('\n\n') }))]
    : [...(native.system ? [{ role: 'system', content: native.system }] : []), ...native.messages.map((m: { role: string; content: string | { text: string }[] }) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map(p => p.text).join('\n\n') }))];
  type Tool = PromptPreviewResult['tools'][number];
  const tools = protocol === 'openai-chat' ? (native.tools ?? []).map((t: { function: Tool }) => t.function)
    : protocol === 'gemini' ? (native.tools?.[0]?.functionDeclarations ?? []).map((t: Tool & { parametersJsonSchema?: Tool['parameters'] }) => ({ name: t.name, description: t.description, parameters: t.parametersJsonSchema ?? t.parameters }))
    : protocol === 'claude' ? (native.tools ?? []).map((t: Tool & { input_schema: Tool['parameters'] }) => ({ name: t.name, description: t.description, parameters: t.input_schema }))
    : (native.tools ?? []).map(({ name, description, parameters }: Tool) => ({ name, description, parameters }));
  return { messages, tools };
}
