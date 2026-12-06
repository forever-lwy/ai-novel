import { compileTaskPrompt } from '../shared/prompt-templates.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chapterTitleSample, MAX_TITLE_REPAIR_CHAPTERS, type ChapterTitlePreview, type ChapterTitleSample } from '../shared/chapter-titles.js';
import type { CapturedModelResponse, ModelRequestSnapshot } from '../shared/types.js';
import { resolveModelConfig } from '../shared/model-settings.js';
import { estimateModelRequestInputTokens, generateStructured, redactModelPayload, structuredRequest } from './providers.js';
import type { SettingsStore } from './security.js';
import type { StoryEngine } from './engine.js';
import { HttpError, type Store } from './store.js';
import { novelText } from './importer.js';

const identifier = z.string().min(1).max(100);
const title = z.string().trim().min(1).max(500).refine(value => !/[\r\n\u0000]/.test(value), '章节标题不能包含换行或空字符');
const sampleSchema = z.object({ chapterId: identifier, title, beginning: z.string().max(4000), ending: z.string().max(1500),
  previous: z.object({ title, ending: z.string().max(600) }).strict().optional(), next: z.object({ title, beginning: z.string().max(600) }).strict().optional() }).strict();
const resultSchema = z.object({ chapters: z.array(z.object({ chapterId: identifier, title, reason: z.string().trim().min(1).max(1000), evidence: z.string().trim().max(500), confidence: z.enum(['high', 'medium', 'low']), multipleChapters: z.boolean() }).strict()).min(1).max(MAX_TITLE_REPAIR_CHAPTERS) }).strict();
const instructionSchema = z.string().trim().max(2000).default('');
export function registerChapterTitleRoutes(app: FastifyInstance, deps: { store: Store; settings: SettingsStore; engine: StoryEngine; source: (id: string) => { confirmed: number; filename: string; project_id: string }; bytes: (id: string) => Uint8Array }) {
  const inFlight = new Set<string>();
  const param = (request: FastifyRequest) => identifier.parse((request.params as { id: string }).id);
  const sourceContext = (sample: ChapterTitleSample, sourceText: string): ChapterTitleSample => {
    const anchor = sample.beginning.trim().slice(0, 200);
    const index = anchor.length >= 12 ? sourceText.indexOf(anchor) : -1;
    if (index < 0 || index !== sourceText.lastIndexOf(anchor)) return sample;
    return { ...sample, sourceContext: sourceText.slice(Math.max(0, index - 800), index + Math.min(anchor.length, 600)) };
  };
  const generate = async (projectId: string, samples: ChapterTitleSample[], instruction: string, reply: import('fastify').FastifyReply, check: () => void): Promise<ChapterTitlePreview> => {
    const settings = deps.settings.get(projectId);
    const role = (['extraction', 'writing', 'planning'] as const).find(role => settings[`${role}Model`] && settings.providers.some(provider => provider.id === settings[`${role}ProviderId`]));
    if (!role) throw new HttpError('请先配置资料提取或正文写作模型，再修复标题。');
    const provider = resolveModelConfig(settings, settings.providers.find(value => value.id === settings[`${role}ProviderId`])!, settings[`${role}Model`]!, role);
    // Client draft keys and database ordering never become model-facing identifiers.
    const modelSamples = samples.map(sample => ({ ...sample, chapterId: randomUUID() }));
    const controller = new AbortController();
    const disconnected = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', disconnected);
    let snapshot: ModelRequestSnapshot | undefined; let capture: CapturedModelResponse | undefined;
    try {
      const request = structuredRequest({ ...compileTaskPrompt(settings.promptTemplates, 'chapterTitles', { sourceText: JSON.stringify({ chapters: modelSamples, instruction }) }), maxOutputTokens: provider.maxOutputTokens, signal: controller.signal, onRequest: value => { snapshot = value; }, onResponse: value => { capture = value; } });
      if (estimateModelRequestInputTokens(provider, request) + provider.maxOutputTokens > provider.contextTokens) throw new HttpError('标题修复材料与输出预留超过模型上下文，请减少章节数量或调整模型参数。');
      const result = await generateStructured(provider, request, value => {
        const parsed = resultSchema.parse(value);
        if (parsed.chapters.length !== modelSamples.length || new Set(parsed.chapters.map(chapter => chapter.chapterId)).size !== modelSamples.length) throw new HttpError('AI 返回的章节缺失或重复，请核对诊断后手动重试。');
        return modelSamples.map((sample, index) => {
          const chapter = parsed.chapters.find(chapter => chapter.chapterId === sample.chapterId);
          if (!chapter) throw new HttpError('AI 返回了不属于本次请求的章节标识。');
          const evidenceTexts = [sample.beginning, sample.ending, sample.sourceContext ?? ''];
          if (chapter.evidence && !evidenceTexts.some(text => text.includes(chapter.evidence))) throw new HttpError('AI 提供的标题依据不在本章原文中。');
          if (chapter.title !== sample.title && chapter.confidence === 'high' && !chapter.evidence) throw new HttpError('AI 高置信度改名缺少本章原文依据。');
          const numberedPrefix = chapter.title.match(/^(?:第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章回节卷部集]|chapter\s+[0-9ivxlcdm]+\b)/i)?.[0];
          if (chapter.title !== sample.title && numberedPrefix && ![sample.title, ...evidenceTexts].some(text => text.includes(numberedPrefix))) throw new HttpError('AI 建议了原文没有依据的章节编号。');
          return { ...chapter, chapterId: samples[index].chapterId, originalTitle: samples[index].title };
        });
      });
      check();
      return { ok: true, suggestions: result.value, inputTokens: result.inputTokens, outputTokens: result.outputTokens, capture };
    } catch (error) {
      const keys = settings.providers.flatMap(provider => provider.apiKey ? [provider.apiKey] : []);
      return JSON.parse(redactModelPayload(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : '标题修复失败，请手动重试。', capture: capture ?? (snapshot ? { request: snapshot, rawResponse: '', text: '', inputTokens: 0, outputTokens: 0 } : undefined) }), keys));
    } finally { reply.raw.removeListener('close', disconnected); }
  };
  const preview = (path: string, input: (request: FastifyRequest) => { scope: string; projectId: string; samples: ChapterTitleSample[]; instruction: string; check: () => void }) => {
    app.post(path, async (request, reply) => {
      const work = input(request); work.check();
      if (inFlight.has(work.scope)) throw new HttpError('标题修复正在进行，请等待本次结果。', 409);
      inFlight.add(work.scope);
      try { return await generate(work.projectId, work.samples, work.instruction, reply, work.check); }
      finally { inFlight.delete(work.scope); }
    });
  };
  preview('/api/branches/:id/chapter-titles/preview', request => {
    const branchId = param(request);
    const input = z.object({ baseRevisionId: identifier, chapterIds: z.array(identifier).min(1).max(MAX_TITLE_REPAIR_CHAPTERS), instruction: instructionSchema }).strict().parse(request.body);
    const check = () => { deps.engine.assertIdle(branchId); deps.store.assertVersion(branchId, input.baseRevisionId); };
    check();
    if (new Set(input.chapterIds).size !== input.chapterIds.length) throw new HttpError('请勿重复选择同一章节。');
    const state = deps.store.state(branchId);
    const sources = new Map<string, string>();
    const read = (chapterId?: string) => chapterId ? deps.store.chapter(branchId, chapterId) : undefined;
    const samples = input.chapterIds.map(chapterId => {
      const chapter = deps.store.chapter(branchId, chapterId); const index = state.chapters.findIndex(value => value.id === chapterId);
      const sample = chapterTitleSample({ ...chapter, chapterId }, read(state.chapters[index - 1]?.id), read(state.chapters[index + 1]?.id));
      if (!chapter.sourceId) return sample;
      if (!sources.has(chapter.sourceId)) { const source = deps.source(chapter.sourceId); sources.set(chapter.sourceId, novelText(source.filename, deps.bytes(chapter.sourceId))); }
      return sourceContext(sample, sources.get(chapter.sourceId)!);
    });
    return { projectId: deps.store.getBranch(branchId).projectId, scope: `branch:${branchId}`, samples, instruction: input.instruction, check };
  });
  preview('/api/sources/:id/chapter-titles/preview', request => {
    const sourceId = param(request);
    const check = () => { if (deps.source(sourceId).confirmed) throw new HttpError('原文已确认导入，请在正文章节操作中修复标题。', 409); };
    const input = z.object({ chapters: z.array(sampleSchema).min(1).max(MAX_TITLE_REPAIR_CHAPTERS), instruction: instructionSchema }).strict().parse(request.body);
    if (new Set(input.chapters.map(chapter => chapter.chapterId)).size !== input.chapters.length) throw new HttpError('请勿重复选择同一章节。');
    const source = deps.source(sourceId); const text = novelText(source.filename, deps.bytes(sourceId));
    return { projectId: source.project_id, scope: `source:${sourceId}`, samples: input.chapters.map(sample => sourceContext(sample, text)), instruction: input.instruction, check };
  });
  app.post('/api/branches/:id/chapter-titles/apply', async request => {
    const branchId = param(request); deps.engine.assertIdle(branchId);
    const input = z.object({ baseRevisionId: identifier, changes: z.array(z.object({ chapterId: identifier, originalTitle: title, title }).strict()).min(1).max(MAX_TITLE_REPAIR_CHAPTERS) }).strict().parse(request.body);
    return deps.store.updateChapterTitles(branchId, input.baseRevisionId, input.changes);
  });
}
