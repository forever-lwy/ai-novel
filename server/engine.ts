import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CapturedModelResponse, ExtractionResult, GenerateInput, ImageSettings, Job, JobKind, ModelActivityEvent, ModelOutputDetail, ModelOutputRecord, ModelOutputSummary, ModelRequest, OutputIssue, OutputStage, ProviderConfig, ModelRole, Settings, StoryState, WritingActivity, WritingEvent, PromptTask } from '../shared/types.js';
import { normalizeModelSettings, resolveModelConfig } from '../shared/model-settings.js';
import { normalizeTaskSettings } from '../shared/task-settings.js';
import { compileTaskPrompt, imageDeliveryPrompts, normalizePromptTemplates } from '../shared/prompt-templates.js';
import { writingResponseTool } from '../shared/writing-output.js';
import type { PromptRuntime, PromptPreviewInput, PromptPreviewResult } from '../shared/prompt-runtime.js';
import { emptyState } from '../shared/types.js';
import { generateStructured, generateText, buildRequestSnapshot, estimateModelRequestInputTokens, ModelOutputError, ModelInteractionPause, ModelChapterComplete, parseStructuredText, redactModelPayload, unwrapModelOutput, validateProviderOptions } from './providers.js';
import { normalizeChapterWords, chapterBudgetReached, chapterBudgetInstruction } from '../shared/rpg-chapter.js';
import { HttpError, OutputValidationError, Store, rpgSetupSchema, rpgChoiceSchema } from './store.js';
import { extractionContext, normalizeExtraction, splitExtractionBlocks as splitBlocks } from './extraction.js';
import { buildWritingContext } from './writing-context.js';
import { resolveWritingAuthor } from './authors.js';
import { formatWritingAuthor, type WritingAuthor } from '../shared/author-style.js';
import { architectureResearch, chapterCatalog, hasReturnedToolResult, parseArchitecture, savedArchitecture, writingReferences, type RewriteSource } from './writing-architecture.js';
import { chapterNamingRequest, parseGeneratedChapterTitle } from './chapter-naming.js';
import type { ImageService } from './images.js';
import type { ExtensionService } from './extensions.js';
import { normalizeImageSettings } from '../shared/image-settings.js';
import { imageModelCapabilities } from '../shared/image-capabilities.js';
import { imageEntity, imageParametersSchema } from './image-store.js';
import { findEntitiesByName } from './entity-resolution.js';
import { sceneParagraphs, scenePlacementRequest, parseScenePlacements } from './image-placement.js';
import type { ModelTool, WritingImageRequest, RpgChoice, ModelToolContinuation, StoryReference } from '../shared/types.js';
export { extractionSchema } from './extraction.js';

const now = () => new Date().toISOString();
const estimateTokens = (text: string) => Math.ceil([...text].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 1.3 : 0.3), 0));
const MAX_COMPRESSION_PASSES = 3;
interface CompressionWork { pass: number; chunks: string[]; index: number; results: string[]; completed: number }
const requestTokens = (provider: ProviderConfig, request: ModelRequest) => request.messages?.length || request.tools?.length || request.structuredOutput ? estimateModelRequestInputTokens(provider, request) : estimateTokens(request.system + request.prompt);
/** Size segments using the selected template, including repeated variables and JSON requirements. */
function compressionChunks(source: string, provider: ProviderConfig, build: (text: string) => ModelRequest): string[] {
  // A whitespace-only sizing probe still needs a user message; it is never sent to the model.
  const fits = (text: string) => requestTokens(provider, build(text.trim() ? text : `${text}\u200b`)) + provider.maxOutputTokens <= provider.contextTokens;
  const characters = [...source]; const chunks: string[] = [];
  if (!fits(characters[0] ?? ' ')) throw new HttpError('摘要压缩提示词与完整输出上限已超出摘要压缩模型的上下文，请缩短提示词或提高上下文上限');
  for (let start = 0; start < characters.length;) {
    let low = 0; let high = Math.min(characters.length - start, Math.ceil(provider.contextTokens / 0.3));
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      if (fits(characters.slice(start, start + size).join(''))) low = size; else high = size - 1;
    }
    if (!low) throw new HttpError('摘要压缩提示词没有足够空间容纳摘要内容，请缩短提示词或提高上下文上限');
    let end = start + low;
    if (end < characters.length) {
      const lastBreak = characters.slice(start, end).lastIndexOf('\n') + start + 1;
      if (lastBreak > start + low / 2) end = lastBreak;
    }
    chunks.push(characters.slice(start, end).join('')); start = end;
  }
  return chunks;
}

export interface TextModels { generateText: typeof generateText; generateStructured: typeof generateStructured }
/** Durable, single-writer-per-story queue. Progress and story revisions commit in one SQLite transaction. */
export class StoryEngine {
  private controllers = new Map<string, AbortController>();
  private runs = new Map<string, Promise<void>>();
  private writingListeners = new Map<string, Set<(event: WritingEvent) => void>>();
  private deletingProjects = new Set<string>();
  private started = false;
  private closed = false;
  private chargedExtractionErrors = new WeakSet<ModelOutputError>();
  activeJobIds(): ReadonlySet<string> { return new Set([...this.controllers.keys(), ...this.runs.keys()]); }
  private nonRetryableExtractionErrors = new WeakSet<Error>();
  constructor(private store: Store, private getSettings: (projectId?: string) => Settings, private models: TextModels = { generateText, generateStructured }, private images?: Pick<ImageService, 'generateAutomatic'> & Partial<Pick<ImageService, 'generateDuringWriting' | 'writingProgress' | 'bindWritingChapter' | 'applyScenePlacement'>>, private extensions?: ExtensionService) {}
  start() {
    if (this.started) return; this.started = true;
    for (const job of this.jobsInternal()) if (job.kind === 'plan' && job.payload.purpose !== 'compress-summary' && ['queued', 'running', 'paused', 'failed'].includes(job.status)) {
      job.status = 'cancelled'; job.message = '剧情规划功能已移除；原记录保留供查看'; job.error = undefined; this.save(job);
    }
    // Upgrade pre-release queues once; prose belongs in immutable input rows, never in the hot job record.
    for (const job of this.jobsInternal()) if (Array.isArray(job.payload.chapters)) {
      const chapters = job.payload.chapters as { title: string; text: string }[];
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const insert = this.store.db.prepare('INSERT OR IGNORE INTO job_import_chapters VALUES(?,?,?,?)');
        chapters.forEach((c, index) => insert.run(job.id, index, c.title, c.text));
        delete job.payload.chapters; this.save(job); this.store.db.exec('COMMIT');
      } catch (e) { this.store.db.exec('ROLLBACK'); throw e; }
    }
    for (const job of this.jobsInternal()) if (job.status === 'running' || job.status === 'completed' && typeof job.payload.pendingIllustrationChapterId === 'string') { job.status = 'paused'; job.message = '服务已重启，进度已保存，请手动继续'; this.save(job); }
    // Reconcile a crash between saving prose and associating its CGs locally;
    // any newly recovered paid placement request remains paused.
    for (const writing of this.jobsInternal()) if (writing.kind === 'generate' && writing.status === 'completed' && typeof writing.payload.pendingCGChapterId === 'string') {
      const chapterId = writing.payload.pendingCGChapterId;
      try {
        if (!this.store.state(writing.branchId).chapters.some(chapter => chapter.id === chapterId)) continue;
        writing.baseRevisionId = this.store.getBranch(writing.branchId).revisionId;
        this.bindChapterImages(writing, chapterId, true);
      } catch { /* Deleted branches and superseded prose cannot receive recovered CGs. */ }
    }
    this.pump();
  }
  async close() {
    this.closed = true;
    for (const [jobId, controller] of this.controllers) {
      const job = this.get(jobId);
      if (job.kind === 'generate' && job.status === 'running') { job.status = 'paused'; job.message = '服务已停止；生成过程已保留，请手动继续'; this.save(job); }
      controller.abort();
    }
    await Promise.allSettled([...this.runs.values()]);
  }
  async deleteProject(projectId: string, cleanup?: () => void) {
    this.store.getProject(projectId);
    if (this.deletingProjects.has(projectId)) throw new HttpError('作品正在删除，请稍候', 409);
    this.deletingProjects.add(projectId);
    try {
      const jobs = this.jobsInternal(projectId);
      for (const job of jobs) {
        if (['queued', 'running', 'paused', 'failed'].includes(job.status)) {
          job.status = 'cancelled'; job.message = '作品正在删除，任务已停止'; this.save(job);
        }
        this.controllers.get(job.id)?.abort();
      }
      // Response capture and failure handling may still write while an aborted request unwinds.
      // Wait for those callbacks before removing their persistent records.
      await Promise.allSettled(jobs.flatMap(job => { const run = this.runs.get(job.id); return run ? [run] : []; }));
      this.store.deleteProject(projectId, cleanup);
    } finally { this.deletingProjects.delete(projectId); }
  }
  private jobsInternal(projectId?: string, onlyActive = false): Job[] {
    const where = [projectId ? 'project_id=?' : '', onlyActive ? "status IN ('queued','running','paused')" : ''].filter(Boolean).join(' AND ');
    const rows = this.store.db.prepare(`SELECT data FROM jobs${where ? ` WHERE ${where}` : ''} ORDER BY rowid DESC`).all(...(projectId ? [projectId] : []));
    return rows.map(r => JSON.parse(String(r.data)) as Job);
  }
  assertIdle(branchId: string) {
    const branch = this.store.getBranch(branchId);
    if (this.closed) throw new HttpError('任务服务正在关闭', 503);
    if (this.deletingProjects.has(branch.projectId)) throw new HttpError('作品正在删除', 409);
    if (this.jobsInternal(branch.projectId).some(job => job.kind !== 'image-placement' && job.branchId === branchId && (['queued', 'running', 'paused'].includes(job.status) || this.controllers.has(job.id)))) throw new HttpError('请先完成或取消当前故事线的任务，再操作章节或资料', 409);
  }
  reextractChapter(branchId: string, base: string, chapterId: string) {
    this.assertIdle(branchId); this.store.assertVersion(branchId, base); this.store.chapter(branchId, chapterId);
    // Missing model configuration must not clear already extracted materials.
    this.provider('extraction', this.store.getBranch(branchId).projectId);
    let job!: Job;
    const view = this.store.clearChapterExtraction(branchId, base, chapterId, revisionId => {
      job = { id: randomUUID(), projectId: this.store.getBranch(branchId).projectId, branchId, baseRevisionId: revisionId, kind: 'extract', status: 'queued', progress: 0, total: 1, message: '等待重新提取所选章节', inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now(), payload: { targetChapterId: chapterId, extractChapterId: chapterId, blockIndex: 0 } };
      this.save(job);
    });
    queueMicrotask(() => this.pump()); return { view, job: this.publicJob(job) };
  }
  listJobs(projectId?: string): Job[] {
    const visible = new Set(this.store.db.prepare("SELECT id FROM branches WHERE json_extract(data,'$.deletedAt') IS NULL").all().map(row => String(row.id)));
    return this.jobsInternal(projectId).filter(job => visible.has(job.branchId)).map(j => this.publicJob(j));
  }
  listWritingActivities(jobId: string): WritingActivity[] {
    const job = this.get(jobId); if (job.kind !== 'generate') throw new HttpError('此任务不是正文生成任务', 400);
    return this.store.listWritingActivities(jobId);
  }
  listOutputs(jobId: string): ModelOutputSummary[] { this.get(jobId); return this.store.outputs.list(jobId); }
  private output(jobId: string, outputId: string): ModelOutputRecord { this.get(jobId); const output = this.store.outputs.get(outputId); if (!output || output.jobId !== jobId) throw new HttpError('模型输出不存在', 404); return output; }
  private outputBlocker(job: Job, output: ModelOutputRecord): string | undefined {
    if (output.stage === 'architecture') return '本轮架构输出仅供查看，完成的指引会交给正式写作';
    if (output.stage === 'recall') return '原文召回记录供查看；需要重新选择时请重试写作任务';
    if (output.stage === 'image-placement') return '插画定位记录供查看；需要重新匹配时请重试独立定位任务';
    if (output.status === 'applied') return '此输出已经应用，不能重复应用';
    if (job.payload.rpgChoice && !job.payload.rpgChoiceAnswer && !job.payload.generatedChapterId && !job.payload.rpgNextChoice) return '剧情正在等待用户选择，请先回答当前剧情节点';
    if (output.stage === 'planning' && job.payload.purpose !== 'compress-summary') return '剧情规划功能已移除，历史输出仅供查看';
    if (!['failed', 'paused'].includes(job.status)) return '请先暂停任务；已取消、过期或完成的任务不能应用输出';
    if (this.controllers.has(job.id)) return '请求仍在结束中，请稍后再应用';
    if (job.branchId !== output.branchId || job.baseRevisionId !== output.baseRevisionId || this.store.getBranch(job.branchId).revisionId !== output.baseRevisionId) return '故事线已有新版本，此输出只能查看';
    if (this.jobsInternal(undefined, true).some(other => other.kind !== 'image-placement' && job.kind !== 'image-placement' && other.id !== job.id && other.branchId === job.branchId)) return '本故事线有其他进行中的任务';
    if (output.stage === 'extraction' && (String(job.payload.extractChapterId ?? '') !== output.chapterId || Number(job.payload.blockIndex ?? 0) !== output.blockIndex)) return '资料整理进度已经变化，此输出只能查看';
    if (output.stage === 'chapter-title' && job.payload.pendingTitleChapterId !== output.chapterId) return '章节命名进度已经变化，此输出只能查看';
    if (['planning', 'compression'].includes(output.stage) && job.payload.purpose === 'compress-summary' && output.blockIndex !== undefined && output.blockIndex !== (job.payload.compressionWork as CompressionWork | undefined)?.completed) return '摘要压缩进度已经变化，此输出只能查看';
    return undefined;
  }
  outputDetail(jobId: string, outputId: string): ModelOutputDetail {
    const output = this.output(jobId, outputId); const job = this.get(jobId); let sourceParagraphs: ModelOutputDetail['sourceParagraphs'] = [];
    if (output.chapterId) {
      const state = this.store.revisionState(output.baseRevisionId);
      if (state.chapters.some(c => c.id === output.chapterId)) {
        const row = this.store.db.prepare('SELECT text FROM chapter_texts WHERE id=?').get(output.chapterId);
        if (row) sourceParagraphs = splitBlocks(String(row.text))[output.blockIndex ?? 0]?.sources ?? [];
      }
    }
    const unavailableReason = this.outputBlocker(job, output); return { output, sourceParagraphs, canApply: !unavailableReason, unavailableReason };
  }
  private capture(job: Job, stage: OutputStage, response: CapturedModelResponse, chapterId?: string, blockIndex?: number): ModelOutputRecord {
    const output = this.store.outputs.create({ jobId: job.id, projectId: job.projectId, branchId: job.branchId, baseRevisionId: job.baseRevisionId, stage, chapterId, blockIndex }, this.safeCapture(response));
    const fresh = this.get(job.id); fresh.payload.lastOutputId = output.id; this.save(fresh); return output;
  }
  private safeCapture(response: CapturedModelResponse): CapturedModelResponse { return JSON.parse(this.redact(JSON.stringify(response))) as CapturedModelResponse; }
  private issues(error: unknown): OutputIssue[] {
    if (error instanceof OutputValidationError) return error.issues;
    const supplied = error && typeof error === 'object' && 'issues' in error ? (error as { issues?: unknown }).issues : undefined;
    if (Array.isArray(supplied) && supplied.length) return supplied.map(issue => ({ ...issue, path: Array.isArray(issue.path) ? issue.path.reduce((path: string, part: string | number) => path + (typeof part === 'number' ? `[${part}]` : `${path ? '.' : ''}${part}`), '') || '$' : String(issue.path ?? '$'), message: String(issue.message ?? '格式不正确') }));
    return [{ path: '$', message: error instanceof Error ? error.message : '输出未通过校验' }];
  }
  private failOutput(output: ModelOutputRecord, error: unknown) { if (this.store.outputs.get(output.id)?.status !== 'applied') this.store.outputs.update(output.id, { status: 'invalid', error: this.redact(error instanceof Error ? error.message : '输出未通过校验，可在作者模式中修正'), issues: this.issues(error).map(issue => ({ ...issue, path: this.redact(issue.path), message: this.redact(issue.message), ...(issue.quote !== undefined ? { quote: this.redact(issue.quote) } : {}), ...(issue.sourceText !== undefined ? { sourceText: this.redact(issue.sourceText) } : {}) })) }); }
  private redact(text: string): string { return redactModelPayload(text, [...this.getSettings().providers.flatMap(config => config.apiKey ? [config.apiKey] : []), ...(this.extensions?.secrets() ?? [])]); }
  importOutput(jobId: string, text: string): ModelOutputRecord {
    if (this.get(jobId).kind === 'image-placement') throw new HttpError('插画定位输出仅供查看，请重试独立定位任务', 409);
    if (this.get(jobId).payload.pendingStage === 'architecture') throw new HttpError('架构输出仅供查看，请继续架构任务', 409);
    if (this.get(jobId).payload.pendingStage === 'recall') throw new HttpError('原文召回输出仅供查看，请重试写作任务', 409);
    const job = this.get(jobId); if (job.payload.purpose !== 'compress-summary' && (job.kind === 'plan' || job.payload.generatedChapterId && job.payload.pendingStage === 'planning')) throw new HttpError('剧情规划功能已移除，历史输出仅供查看', 410); if (!['failed', 'paused'].includes(job.status) || this.controllers.has(job.id)) throw new HttpError('仅可为已暂停或失败且请求已结束的任务导入输出', 409);
    this.store.assertVersion(job.branchId, job.baseRevisionId);
    let stage = job.payload.pendingStage as OutputStage | undefined;
    let chapterId: string | undefined; let blockIndex: number | undefined;
    if (!stage) {
      if (job.kind === 'plan') { if (job.payload.purpose !== 'compress-summary') throw new HttpError('剧情规划功能已移除，不能导入新的规划输出', 410); stage = 'compression'; }
      else if (job.payload.pendingTitleChapterId) stage = 'chapter-title';
      else if (job.kind === 'import' || job.kind === 'extract' || job.payload.generatedChapterId) stage = 'extraction';
      else stage = 'writing';
    }
    if (stage === 'chapter-title') chapterId = String(job.payload.pendingTitleChapterId ?? '');
    if (stage === 'extraction') {
      chapterId = String(job.payload.extractChapterId ?? job.payload.generatedChapterId ?? job.payload.importCurrentChapterId ?? this.store.state(job.branchId).chapters.find(c => c.status !== 'ready')?.id ?? '');
      if (!chapterId) throw new HttpError('任务没有可恢复的待整理章节', 409);
      blockIndex = Number(job.payload.blockIndex ?? 0); job.payload.extractChapterId = chapterId; job.payload.blockIndex = blockIndex;
    }
    job.payload.pendingStage = stage; this.save(job);
    let displayText = text; let unwrapError: unknown;
    try { displayText = unwrapModelOutput(text); } catch (error) { unwrapError = error; }
    const output = this.capture(job, stage, { rawResponse: text, text: displayText, inputTokens: 0, outputTokens: 0 }, chapterId, blockIndex);
    if (unwrapError) this.failOutput(output, unwrapError); return this.output(job.id, output.id);
  }
  applyOutput(jobId: string, outputId: string, input: { text: string; baseRevisionId: string }): Job {
    let job = this.get(jobId); const output = this.output(jobId, outputId); const blocked = this.outputBlocker(job, output);
    if (blocked) throw new HttpError(blocked, 409);
    if (input.baseRevisionId !== output.baseRevisionId) throw new HttpError('输出绑定版本不匹配，请刷新输出记录', 409);
    const editedText = this.redact(input.text); this.store.outputs.update(output.id, { editedText });
    try {
      if (['planning', 'compression'].includes(output.stage) && job.payload.purpose === 'compress-summary') this.applyCompression(job, output, parseStructuredText(editedText, value => z.object({ text: z.string().min(1) }).parse(value)).text);
      else if (output.stage === 'writing') this.applyWriting(job, output, unwrapModelOutput(editedText), true);
      else if (output.stage === 'chapter-title') this.applyGeneratedTitle(job, output, parseStructuredText(editedText, parseGeneratedChapterTitle).title, true);
      else this.applyExtracted(job, output, parseStructuredText(editedText, value => value), true);
      job = this.get(jobId); return this.publicJob(job);
    } catch (error) { this.failOutput(output, error); throw new HttpError('输出仍未通过校验；修改内容已保存，请查看作者输出记录中的具体位置', 422); }
  }
  private async requestCaptured<T extends { inputTokens: number; outputTokens: number }>(jobId: string, stage: OutputStage, request: ModelRequest, invoke: (request: ModelRequest) => Promise<T>, content: (result: T) => string, chapterId?: string, blockIndex?: number): Promise<{ result: T; output: ModelOutputRecord }> {
    const job = this.live(jobId); job.payload.pendingStage = stage;
    if (chapterId) { job.payload.extractChapterId = chapterId; job.payload.blockIndex = blockIndex ?? 0; } this.save(job);
    let output: ModelOutputRecord | undefined; let received = false; let pending = true; let captureFailed = false; let failedCaptureUsage: CapturedModelResponse | undefined;
    try {
      const saveResponse = (response: CapturedModelResponse) => {
        if (!pending) return;
        try { output = output ? this.store.outputs.completeResponse(output.id, this.safeCapture(response)) : this.capture(job, stage, response, chapterId, blockIndex); received = true; }
        catch (error) { captureFailed = true; failedCaptureUsage = response; throw error; }
      };
      const result = await invoke({ ...request,
        onRequest: snapshot => {
          if (!pending) return;
          try {
            if (stage === 'writing' && snapshot.writingTurn) snapshot = { ...snapshot, writingTurn: { ...snapshot.writingTurn, proseLength: this.redact(this.writingDraft(jobId)).length } };
            output = this.capture(job, stage, { request: snapshot, rawResponse: '', text: '', inputTokens: 0, outputTokens: 0 }, chapterId, blockIndex);
          } catch (error) { captureFailed = true; throw error; }
        },
        onResponse: saveResponse,
      });
      if (!received) saveResponse({ rawResponse: content(result), text: content(result), inputTokens: result.inputTokens, outputTokens: result.outputTokens });
      if (!output) throw new Error('模型输出未能保存');
      if (stage === 'writing') output = this.store.outputs.update(output.id, { normalizedText: this.redact(content(result)) });
      this.charge(jobId, result, request.resumeDraft ? content(result).slice(request.resumeDraft.length) : content(result), stage); this.live(jobId); return { result, output };
    } catch (error) {
      // Providers may wrap a failed persistence callback; retain the response charge and stop extraction retries.
      if (stage === 'extraction' && captureFailed) {
        if (failedCaptureUsage && !(error instanceof ModelOutputError)) error = new ModelOutputError(error instanceof Error ? error.message : '保存模型响应失败', failedCaptureUsage);
        if (error instanceof Error) this.nonRetryableExtractionErrors.add(error);
      }
      if (error instanceof ModelInteractionPause) { this.chargeRpgUsage(jobId, error); throw error; }
      if (output) { if (stage === 'writing') { const draft = this.writingDraft(jobId); if (draft) this.store.outputs.update(output.id, { normalizedText: this.redact(draft) }); } this.failOutput(output, error); }
      throw error;
    }
    finally { pending = false; }
  }
  private writingDraft(jobId: string): string {
    const row = this.store.db.prepare('SELECT text FROM job_writing_drafts WHERE job_id=?').get(jobId);
    return String(row?.text ?? '');
  }
  private restoreRpgDraft(jobId: string, checkpoint: ModelToolContinuation, signal: AbortSignal): string {
    const draft = this.writingDraft(jobId);
    // Some gateways put the complete turn only in their final response.
    if (typeof checkpoint.text === 'string' && checkpoint.text.length > draft.length && checkpoint.text.startsWith(draft)) {
      this.writingDelta(jobId, checkpoint.text.slice(draft.length), signal);
      return checkpoint.text;
    }
    return draft;
  }
  private publicJob(job: Job, draft?: string): Job {
    const pendingChoice = job.status === 'paused' && !job.payload.rpgChoiceAnswer && !job.payload.generatedChapterId && !job.payload.rpgNextChoice ? job.payload.rpgChoice as RpgChoice | undefined : undefined;
    const rpgDraft = (job.payload.rpgContinuation as ModelToolContinuation | undefined)?.text;
    const interrupted = job.kind === 'generate' && !job.payload.generatedChapterId && !pendingChoice && ['paused', 'failed'].includes(job.status);
    const canResumeDraft = interrupted && Boolean((draft ?? this.writingDraft(job.id)).trim() || typeof rpgDraft === 'string' && rpgDraft.trim());
    const canResumeTools = interrupted && (Boolean(job.payload.rpgContinuation) || this.store.hasWritingToolResults(job.id));
    const canResumeArchitecture = interrupted && (job.payload.writingArchitecture as { turnId?: string } | undefined)?.turnId === ((job.payload.rpgChoiceAnswer as { choiceId?: string } | undefined)?.choiceId ?? 'initial');
    return {
      ...job, ...(canResumeArchitecture ? { canResumeArchitecture } : {}), ...(canResumeDraft ? { canResumeDraft } : {}), ...(canResumeTools ? { canResumeTools } : {}), pendingChoice,
      chapterStartChoiceId: (job.payload.rpgChapterAnswer as { choiceId?: string } | undefined)?.choiceId,
      usageEstimated: Boolean(job.payload.usageEstimated), generatedChapterId: job.payload.generatedChapterId as string | undefined,
      title: job.payload.title as string | undefined,
      generationInput: job.kind === 'generate' ? {
        mode: job.payload.mode as GenerateInput['mode'], instruction: String(job.payload.instruction ?? ''),
        authorId: (job.payload.writingAuthor as WritingAuthor | undefined)?.id ?? null,
        maxWords: job.payload.maxWords as number | undefined, title: job.payload.autoTitle ? undefined : job.payload.title as string | undefined,
      } : undefined,
      purpose: job.payload.purpose === 'compress-summary' ? 'compress-summary' : undefined, payload: {},
    };
  }
  writingSnapshot(jobId: string): Extract<WritingEvent, { type: 'snapshot' }> {
    const job = this.get(jobId); if (job.kind !== 'generate') throw new HttpError('此任务不是正文生成任务', 400);
    const text = this.writingDraft(jobId);
    return JSON.parse(this.redact(JSON.stringify({ type: 'snapshot', text, title: String(job.payload.title ?? '新章节'), job: this.publicJob(job, text), chapterId: job.payload.generatedChapterId as string | undefined, activities: this.store.listWritingActivities(jobId) }))) as Extract<WritingEvent, { type: 'snapshot' }>;
  }
  subscribeWriting(jobId: string, listener: (event: WritingEvent) => void): () => void {
    this.writingSnapshot(jobId); const listeners = this.writingListeners.get(jobId) ?? new Set(); listeners.add(listener); this.writingListeners.set(jobId, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.writingListeners.delete(jobId); };
  }
  private emitWriting(jobId: string, event: WritingEvent) { for (const listener of this.writingListeners.get(jobId) ?? []) listener(event); }
  private writingActivity(jobId: string, event: ModelActivityEvent, signal: AbortSignal, attemptStart: number, scope?: string) {
    const job = this.live(jobId, signal);
    const prefix = scope ?? job.payload.writingActivityScope;
    const id = prefix ? `${prefix}:${event.id}` : event.id;
    const safeEvent = JSON.parse(this.redact(JSON.stringify({ ...event, id }))) as ModelActivityEvent;
    const activity = this.store.recordWritingActivity(jobId, safeEvent, json => this.redact(json), attemptStart);
    if (activity) this.emitWriting(jobId, { type: 'activity', activity });
  }
  /** Called after a chapter transaction commits, so clients see final activity before the closing status. */
  private notifyWriting(job: Job, activities = this.store.listWritingActivities(job.id).filter(activity => activity.status !== 'running')) {
    for (const activity of activities) this.emitWriting(job.id, { type: 'activity', activity });
    this.emitWriting(job.id, { type: 'status', job: this.publicJob(job), chapterId: job.payload.generatedChapterId as string | undefined });
  }
  private writingDelta(jobId: string, text: string, signal: AbortSignal) {
    if (!text) return; this.live(jobId, signal);
    this.store.db.prepare('INSERT INTO job_writing_drafts VALUES(?,?) ON CONFLICT(job_id) DO UPDATE SET text=text || excluded.text').run(jobId, text);
    this.emitWriting(jobId, { type: 'delta', text });
  }
  private get(jobId: string): Job { const row = this.store.db.prepare('SELECT data FROM jobs WHERE id=?').get(jobId); if (!row) throw new HttpError('任务不存在', 404); return JSON.parse(String(row.data)); }
  private save(job: Job, publish = true) {
    job.updatedAt = now(); this.store.db.prepare('INSERT INTO jobs(id,branch_id,project_id,status,data) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET branch_id=excluded.branch_id,project_id=excluded.project_id,status=excluded.status,data=excluded.data').run(job.id, job.branchId, job.projectId, job.status, JSON.stringify(job));
    if (job.kind === 'generate' || job.payload.writingJobId) this.images?.writingProgress?.(job.branchId);
    if (job.kind === 'generate') {
      const activities = ['completed', 'failed', 'cancelled', 'stale', 'paused'].includes(job.status) && !(job.status === 'paused' && job.payload.rpgChoice && !job.payload.rpgChoiceAnswer && !job.payload.generatedChapterId && !job.payload.rpgNextChoice)
        ? this.store.finishWritingActivities(job.id, job.status === 'completed' ? undefined : this.redact(job.error || job.message)) : [];
      if (publish) this.notifyWriting(job, activities);
    }
  }
  enqueue(branchId: string, kind: JobKind, payload: Record<string, unknown>, onQueued?: () => void): Job {
    if (this.closed) throw new HttpError('任务服务正在关闭', 503);
    if (kind === 'image-placement') throw new HttpError('插画定位由正文保存后自动创建', 400);
    if (kind === 'plan' && payload.purpose !== 'compress-summary') throw new HttpError('剧情规划功能已移除', 410);
    let branch = this.store.assertVersion(branchId, String(payload.baseRevisionId ?? ''));
    if (this.deletingProjects.has(branch.projectId)) throw new HttpError('作品正在删除，不能创建任务', 409);
    let state = this.store.state(branchId); const rewriting = kind === 'generate' && Boolean(payload.chapterId);
    const startingRpg = kind === 'generate' && payload.mode === 'rpg' && payload.rpg !== undefined;
    const branchJobs = this.jobsInternal().filter(job => job.kind !== 'image-placement' && job.branchId === branchId && ['queued', 'running', 'paused', 'failed'].includes(job.status));
    const backgroundJobs = branchJobs.filter(job => job.kind === 'extract' && (job.status !== 'failed' || this.store.state(branchId).chapters.some(chapter => chapter.status !== 'ready')));
    const unfinished = state.chapters.some(chapter => chapter.status !== 'ready');
    if (rewriting && (backgroundJobs.length || unfinished) && !payload.discardBackground) throw new HttpError('后台资料整理尚未完成，可以等待完成，或选择放弃后台任务后重新生成', 409);
    if (!startingRpg && branchJobs.some(job => ['queued', 'running', 'paused'].includes(job.status) && !(rewriting && payload.discardBackground && job.kind === 'extract'))) throw new HttpError('此故事线已有进行中或暂停的任务，请先完成或取消', 409);
    if ((kind === 'generate' || kind === 'import') && unfinished && !rewriting && !startingRpg) throw new HttpError('请先完成上一章资料整理', 409);
    if (kind === 'import' && (!Array.isArray(payload.chapters) || !payload.chapters.length)) throw new HttpError('导入目录为空');
    if (kind === 'generate') {
      if (payload.branchName !== undefined && (typeof payload.branchName !== 'string' || !payload.branchName.trim() || payload.branchName.trim().length > 200)) throw new HttpError('故事线名称须为 1 至 200 个字符');
      if (!['original', 'continuation', 'fanfiction', 'rewrite', 'rpg'].includes(String(payload.mode))) throw new HttpError('写作模式不正确');
      if (payload.rpg !== undefined && payload.mode !== 'rpg') throw new HttpError('穿越角色设置仅用于 RPG 模式');
      if (state.rpg && payload.mode !== 'rpg') throw new HttpError('RPG 体验线请使用 RPG 模式继续剧情');
      if (payload.mode === 'rpg') {
        if (payload.chapterId || payload.selection || payload.regenerate) throw new HttpError('RPG 模式不支持改写或重新生成章节，请从原作另开体验线');
        if (startingRpg) rpgSetupSchema.parse(payload.rpg);
        else if (!state.rpg) throw new HttpError('请先选择原创角色或已有角色，创建 RPG 体验线');
        else if (state.rpg.nextChoice) throw new HttpError('本章已结束，请先回答章末选择以进入下一章', 409);
      }
      if (payload.chapterId) {
        const chapter = this.store.chapter(branchId, String(payload.chapterId));
        if (payload.selection) { const selection = payload.selection as { start: number; end: number }; if (!Number.isInteger(selection.start) || !Number.isInteger(selection.end) || selection.start < 0 || selection.end <= selection.start || selection.end > chapter.text.length) throw new HttpError('改写片段范围无效'); }
      }
      if (payload.regenerate && !payload.chapterId) throw new HttpError('请指定重新生成的章节');
    }
    const total = kind === 'import' ? (payload.chapters as unknown[]).length : kind === 'extract' ? state.chapters.filter(c => c.status !== 'ready').length : 1;
    const { chapters: inputChapters, ...smallPayload } = payload;
    if (kind === 'generate') {
      const chapterId = typeof payload.chapterId === 'string' ? payload.chapterId : undefined;
      smallPayload.writingAuthor = resolveWritingAuthor(this.store.db, payload.authorId as GenerateInput['authorId'], state.writingAuthor,
        chapterId ? () => this.store.readingState(branchId, chapterId, false).writingAuthor : undefined);
      delete smallPayload.authorId;
      smallPayload.title = typeof payload.title === 'string' ? payload.title.trim() : '';
      smallPayload.autoTitle = !smallPayload.title;
    }
    let job: Job;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      if (startingRpg) {
        const fork = this.store.startRpgFork(branchId, branch.revisionId, payload.rpg as GenerateInput['rpg'] & {}, payload.branchName as string | undefined);
        branch = fork.branch; state = fork.state; smallPayload.rpg = state.rpg;
        smallPayload.sourceBranchId = branchId;
      }
      if (rewriting) {
        const original = this.store.chapter(branchId, String(payload.chapterId));
        const fork = this.store.forkForGeneration(branchId, branch.revisionId, original.id, payload.branchName as string | undefined); branch = fork.branch;
        smallPayload.sourceBranchId = branchId; smallPayload.sourceChapterId = original.id;
        smallPayload.sourceChapterTitle = original.title;
        smallPayload.chapterId = undefined; smallPayload.title = smallPayload.title || original.title;
        if (payload.discardBackground) for (const background of backgroundJobs) { background.status = 'cancelled'; background.message = '作者放弃后台整理，已创建重新生成分支'; this.save(background); }
      }
      if (kind === 'generate') {
        const reference = this.store.resolveSourceReference(branch.id);
        if (reference && !(kind === 'generate' && payload.mode === 'original' && !reference.sourceIds?.length)) smallPayload.sourceReference = reference;
        else delete smallPayload.sourceReference;
        smallPayload.sourceReferenceCaptured = true;
      }
      if (kind === 'generate' && !smallPayload.title) smallPayload.title = '新章节';
      job = { id: randomUUID(), projectId: branch.projectId, branchId: branch.id, kind, status: 'queued', baseRevisionId: branch.revisionId, progress: 0, total, message: '已排队', inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now(), payload: structuredClone(smallPayload) };
      if (kind === 'import') {
        const insert = this.store.db.prepare('INSERT INTO job_import_chapters VALUES(?,?,?,?)');
        (inputChapters as { title: string; text: string }[]).forEach((chapter, index) => insert.run(job.id, index, chapter.title, chapter.text));
      }
      this.save(job); onQueued?.(); this.store.db.exec('COMMIT');
    } catch (e) { this.store.db.exec('ROLLBACK'); throw e; }
    if (rewriting && payload.discardBackground) for (const background of backgroundJobs) this.controllers.get(background.id)?.abort();
    queueMicrotask(() => this.pump()); return this.publicJob(job);
  }
  action(jobId: string, action: 'pause' | 'resume' | 'retry' | 'cancel'): Job {
    const job = this.get(jobId);
    this.store.getBranch(job.branchId);
    if (this.deletingProjects.has(job.projectId)) throw new HttpError('作品正在删除，不能操作任务', 409);
    if (action === 'pause' || action === 'cancel') {
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'stale') throw new HttpError('任务已经结束');
      job.status = action === 'pause' ? 'paused' : 'cancelled'; job.message = action === 'pause' ? '已暂停，进度已保存' : '已取消；已经保存的正文和资料保留'; this.save(job); this.controllers.get(job.id)?.abort();
      if (action === 'cancel' && job.payload.generatedChapterId && job.payload.postWritingPlanning === 'pending') {
        job.payload.postWritingPlanning = 'cancelled'; delete job.payload.pendingPlotPlan; delete job.payload.pendingStage; this.save(job);
      }
    } else {
      if (!['paused', 'failed'].includes(job.status)) throw new HttpError('只能继续暂停或失败的任务');
      if (job.payload.rpgChoice && !job.payload.rpgChoiceAnswer && !job.payload.generatedChapterId && !job.payload.rpgNextChoice) throw new HttpError('请先选择剧情选项或填写自定义行动', 409);
      if (job.payload.mode === 'rpg' && job.payload.rpgContinuation && !job.payload.generatedChapterId) this.assertRpgProvider(job);
      if (job.kind === 'plan' && job.payload.purpose !== 'compress-summary') throw new HttpError('剧情规划功能已移除，历史记录仅供查看', 410);
      if (job.kind === 'image-placement') this.assertPlacementCurrent(job); else this.store.assertVersion(job.branchId, job.baseRevisionId);
      if (this.jobsInternal(undefined, true).some(other => other.kind !== 'image-placement' && job.kind !== 'image-placement' && other.id !== job.id && other.branchId === job.branchId)) throw new HttpError('故事线已有其他任务', 409);
      if (job.kind === 'generate' && !job.payload.generatedChapterId) job.payload.writingRecovery = action;
      delete job.payload.extractionRetry;
      job.status = 'queued'; job.error = undefined; job.message = '等待继续'; this.save(job); queueMicrotask(() => this.pump());
    }
    return this.publicJob(job);
  }
  choose(jobId: string, input: { choiceId: string; optionId?: string; customText?: string; baseRevisionId?: string; branchId?: string; authorId?: string | null }): Job {
    const job = this.get(jobId);
    if (this.deletingProjects.has(job.projectId)) throw new HttpError('作品正在删除，不能提交剧情选择', 409);
    const branchId = input.branchId ?? job.branchId;
    const branch = this.store.getBranch(branchId);
    if (branch.projectId !== job.projectId) throw new HttpError('此剧情选项不属于当前作品', 409);
    const state = this.store.state(branchId);
    const nextChoice = state.rpg?.nextChoice;
    if (job.kind === 'generate' && job.payload.mode === 'rpg' && nextChoice?.jobId === job.id && nextChoice.id === input.choiceId) {
      if (!input.baseRevisionId) throw new HttpError('章末选择需要当前故事版本，请刷新后重试', 409);
      this.store.assertVersion(branchId, input.baseRevisionId);
      if (state.chapters.at(-1)?.id !== nextChoice.chapterId || nextChoice.chapterId !== job.payload.generatedChapterId) throw new HttpError('章末剧情已经变化，此选项已失效', 409);
      if (state.chapters.some(chapter => chapter.status !== 'ready')) throw new HttpError('请先完成本章资料整理，再选择进入下一章', 409);
      if (this.jobsInternal(undefined, true).some(other => other.kind !== 'image-placement' && other.branchId === branchId)) throw new HttpError('故事线已有进行中或暂停的任务，请先完成或取消', 409);
      const answer = this.choiceAnswer(nextChoice, input);
      const writingAuthor = resolveWritingAuthor(this.store.db, input.authorId, state.writingAuthor);
      // The choice, new version and next job commit together; a duplicate cannot queue another request.
      delete state.rpg!.nextChoice;
      const reference = this.store.resolveSourceReference(branchId);
      const title = '新章节';
      let nextJob!: Job;
      this.store.commit(branchId, branch.revisionId, state, '确认章末选择，开始下一章', revisionId => {
        nextJob = { id: randomUUID(), projectId: job.projectId, branchId, kind: 'generate', status: 'queued', baseRevisionId: revisionId, progress: 0, total: 1, message: '已保存章末选择，等待开始下一章', inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now(), payload: { mode: 'rpg', writingAuthor, instruction: nextChoice.instruction, maxWords: nextChoice.maxWords, title, autoTitle: true, rpgChapterAnswer: { question: nextChoice.question, ...answer, ...(nextChoice.followingChoices?.length ? { unansweredQuestions: nextChoice.followingChoices } : {}) }, sourceReferenceCaptured: true, ...(reference ? { sourceReference: reference } : {}) } };
        this.save(nextJob, false);
      });
      this.notifyWriting(nextJob); queueMicrotask(() => this.pump()); return this.publicJob(nextJob);
    }
    if (branchId !== job.branchId) throw new HttpError('此剧情选项已失效或不属于当前故事线', 409);
    const choice = job.payload.rpgChoice as RpgChoice | undefined;
    if (job.kind !== 'generate' || job.payload.mode !== 'rpg' || job.status !== 'paused' || !choice || choice.id !== input.choiceId || job.payload.rpgChoiceAnswer) throw new HttpError('此剧情选项已失效或已经回答，请刷新后重试', 409);
    if (input.authorId !== undefined) throw new HttpError('同一章沿用开始时的作者，在章末选择时可更换下一章的作者。');
    this.store.assertVersion(job.branchId, job.baseRevisionId);
    this.assertRpgProvider(job);
    const answer = this.choiceAnswer(choice, input);
    if (this.jobsInternal(undefined, true).some(other => other.kind !== 'image-placement' && job.kind !== 'image-placement' && other.id !== job.id && other.branchId === job.branchId)) throw new HttpError('故事线已有其他任务', 409);
    const legacy = job.payload.rpgWritingOnly ? undefined : job.payload.rpgContinuation as ModelToolContinuation | undefined;
    if (legacy?.pending) {
      // Finish any other questions from an old parallel batch locally before starting a tool-free writer.
      const start = Number(job.payload.legacyQuestionIndex ?? legacy.pending.nextIndex) + 1;
      for (const [index, call] of legacy.pending.calls.entries()) {
        if (index < start || call.name !== 'ask_user') continue;
        let args: unknown;
        try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments; } catch { continue; }
        const next = rpgChoiceSchema.safeParse(args);
        if (!next.success) continue;
        const decisions = (job.payload.legacyPlayerDecisions ?? []) as unknown[];
        job.payload.legacyPlayerDecisions = [...decisions, { question: choice.question, ...answer }];
        job.payload.legacyQuestionIndex = index;
        job.payload.rpgChoice = { id: randomUUID(), ...next.data }; this.save(job);
        return this.publicJob(job);
      }
    }
    job.payload.rpgChoiceAnswer = answer;
    job.status = 'queued'; job.error = undefined; job.message = '已保存选择，等待继续剧情'; this.save(job);
    queueMicrotask(() => this.pump()); return this.publicJob(job);
  }
  private choiceAnswer(choice: RpgChoice, input: { optionId?: string; customText?: string }) {
    const customText = input.customText?.trim(); const hasOption = Boolean(input.optionId); const hasCustom = Boolean(customText);
    if (hasOption === hasCustom) throw new HttpError('请选择一个选项，或填写一条自定义行动');
    const option = hasOption ? choice.options.find(option => option.id === input.optionId) : undefined;
    if (hasOption && !option) throw new HttpError('所选选项不存在');
    if (customText && customText.length > 10000) throw new HttpError('自定义行动最多 10000 字符');
    return option ? { choiceId: choice.id, optionId: option.id, text: option.label, ...(option.description ? { description: option.description } : {}) } : { choiceId: choice.id, customText, text: customText! };
  }
  private assertRpgProvider(job: Job) {
    const provider = this.provider('writing', job.projectId); const previous = job.payload.rpgProvider as { id: string; protocol: string; model: string; baseUrl: string } | undefined;
    if (previous && (previous.id !== provider.id || previous.protocol !== provider.protocol || previous.model !== provider.model || previous.baseUrl !== provider.baseUrl)) throw new HttpError('RPG 续接需要使用原供应商、协议、服务地址和模型，请恢复原配置后继续', 409);
  }
  private pump() {
    if (!this.started || this.closed) return;
    for (const job of this.jobsInternal(undefined, true).reverse()) if (job.status === 'queued' && !this.deletingProjects.has(job.projectId) && !this.controllers.has(job.id) && (job.kind === 'image-placement' || ![...this.controllers.keys()].some(key => { const running = this.get(key); return running.kind !== 'image-placement' && running.branchId === job.branchId; }))) {
      const controller = new AbortController(); this.controllers.set(job.id, controller); const run = this.run(job.id, controller).finally(() => { this.controllers.delete(job.id); this.runs.delete(job.id); this.pump(); }); this.runs.set(job.id, run);
    }
  }
  private live(jobId: string, signal?: AbortSignal): Job {
    const job = this.get(jobId);
    if (this.closed || job.status !== 'running' || signal && (signal.aborted || this.controllers.get(jobId)?.signal !== signal)) throw new DOMException('任务已停止', 'AbortError');
    if (job.kind === 'image-placement') this.assertPlacementCurrent(job); else this.store.assertVersion(job.branchId, job.baseRevisionId);
    return job;
  }
  private provider(role: ModelRole, projectId: string): ProviderConfig {
    const settings = normalizeModelSettings(this.getSettings(projectId)); const providerId = settings[`${role}ProviderId`]; const config = settings.providers.find(p => p.id === providerId);
    if (role === 'architecture' && !providerId) return this.provider('writing', projectId);
    if (role === 'imagePlacement' && !providerId) return this.provider('extraction', projectId);
    const task = role === 'writing' ? '写作' : role === 'planning' ? '摘要压缩' : role === 'architecture' ? '章节架构' : role === 'imagePlacement' ? 'CG 匹配' : '资料提取';
    if (!config) throw new HttpError(`请先在供应商配置中选择${task}供应商`);
    const model = (settings[`${role}Model`] ?? config.model ?? '').trim();
    if (!model) throw new HttpError(`请先为${task}任务选择或填写模型名称`);
    return resolveModelConfig(settings, config, model, role);
  }
  private budget(job: Job, provider: ProviderConfig, request: ModelRequest): ModelRequest {
    const inputEstimate = requestTokens(provider, request);
    const output = Math.min(request.maxOutputTokens ?? provider.maxOutputTokens, provider.maxOutputTokens);
    if (inputEstimate + output > provider.contextTokens) throw new HttpError(`本次预估输入 ${inputEstimate} tokens，加上单次输出上限 ${output} tokens，超过上下文上限 ${provider.contextTokens} tokens。请提高上下文上限或缩短输入；不会自动缩减单次输出上限。`);
    job.payload = { ...job.payload, lastRequestInputEstimate: inputEstimate, lastRequestOutputLimit: output }; this.save(job);
    return { ...request, maxOutputTokens: output };
  }
  private charge(jobId: string, result: { inputTokens: number; outputTokens: number; usageEstimated?: boolean }, output: string, stage: OutputStage = 'writing') {
    const job = this.get(jobId); const missingUsage = !result.inputTokens || !result.outputTokens;
    if (stage === 'writing' && job.payload.mode === 'rpg' && job.payload.rpgContinuation) { this.chargeRpgUsage(jobId, result); return; }
    job.inputTokens += result.inputTokens || Number(job.payload.lastRequestInputEstimate ?? 0); job.outputTokens += result.outputTokens || estimateTokens(output);
    if (missingUsage || result.usageEstimated) job.payload.usageEstimated = true; this.save(job);
  }
  private chargeRpgUsage(jobId: string, cumulative: { inputTokens: number; outputTokens: number; usageEstimated?: boolean }) {
    const job = this.get(jobId); const charged = (job.payload.rpgChargedUsage ?? { inputTokens: 0, outputTokens: 0 }) as { inputTokens: number; outputTokens: number };
    job.inputTokens += Math.max(0, cumulative.inputTokens - charged.inputTokens); job.outputTokens += Math.max(0, cumulative.outputTokens - charged.outputTokens);
    job.payload.rpgChargedUsage = { inputTokens: Math.max(charged.inputTokens, cumulative.inputTokens), outputTokens: Math.max(charged.outputTokens, cumulative.outputTokens) };
    if (cumulative.usageEstimated || (job.payload.rpgContinuation as ModelToolContinuation | undefined)?.usageEstimated) job.payload.usageEstimated = true;
    this.save(job);
  }
  private promptVariables(job: Job, state = this.store.state(job.branchId)): Record<string, string> {
    const project = this.store.getProject(job.projectId);
    return { projectTitle: project.title, premise: state.premise ?? project.premise, instruction: String(job.payload.instruction ?? '') };
  }
  private writingReference(job: Job) {
    let reference = job.payload.sourceReference as StoryReference | undefined;
    // Old jobs and derived lines acquire a reference without rewriting historical states.
    if (!reference && !job.payload.sourceReferenceCaptured) {
      reference = this.store.resolveSourceReference(job.branchId);
      if (reference && job.kind === 'generate' && job.payload.mode === 'original' && !reference.sourceIds?.length) reference = undefined;
      if (reference) job.payload.sourceReference = reference;
      job.payload.sourceReferenceCaptured = true; this.save(job);
    }
    return reference && !(job.kind === 'generate' && job.payload.mode === 'original' && !reference.sourceIds?.length) ? this.store.originalReference(job.branchId, reference) : undefined;
  }
  private async designChapter(jobId: string, context: ReturnType<typeof buildWritingContext>, source: RewriteSource | undefined, draft: string, signal: AbortSignal) {
    let job = this.live(jobId, signal);
    const turnId = (job.payload.rpgChoiceAnswer as { choiceId?: string } | undefined)?.choiceId ?? 'initial';
    const previous = job.payload.writingArchitecture ? savedArchitecture.parse(job.payload.writingArchitecture) : undefined;
    if (previous && previous.baseRevisionId !== job.baseRevisionId) throw new HttpError('已保存的大纲所属版本已经变化', 409);
    let plan = previous;
    if (!plan || plan.turnId !== turnId) {
      job.message = '正在查阅资料、安排节拍并生成章节大纲'; job.payload.pendingStage = 'architecture'; this.save(job);
      const state = this.store.state(job.branchId);
      const provider = this.provider('architecture', job.projectId);
      const settings = normalizeTaskSettings(this.getSettings(job.projectId).taskSettings).architecture;
      const scope = `architecture:${turnId}:`;
      const activities = this.store.listWritingActivities(jobId).filter(hasReturnedToolResult);
      const earlier = activities.filter(activity => activity.id.startsWith(scope) || !previous && !activity.id.startsWith('architecture:'));
      const loads = job.payload.architectureLoads as { turnId: string; entries: Record<string, string> } | undefined;
      const extensions = this.extensions?.session(signal, loads?.turnId === turnId ? loads.entries : undefined);
      const research = architectureResearch([...context.tools, ...(extensions?.tools ?? [])], earlier);
      const illustrations = this.imageTools(jobId);
      const available = context.referenceChapters.filter(chapter => !chapter.included && chapter.text !== source?.text);
      const candidates = settings.maxChapters ? available : [];
      const oldSelection = job.payload.writingRecall as { baseRevisionId?: string; chapterKeys?: string[] } | undefined;
      if (oldSelection && oldSelection.baseRevisionId !== job.baseRevisionId) throw new HttpError('旧任务的参考资料已不属于当前起始版本', 409);
      const oldChapters = Array.isArray(oldSelection?.chapterKeys)
        ? available.filter(chapter => oldSelection.chapterKeys!.includes(chapter.key)) : [];
      const answer = job.payload.rpgChoiceAnswer ? { question: (job.payload.rpgChoice as RpgChoice)?.question, answer: job.payload.rpgChoiceAnswer, priorAnswers: job.payload.legacyPlayerDecisions } : job.payload.rpgChapterAnswer;
      const decisions = activities.filter(activity => activity.name === 'ask_user').map(activity => ({
        question: activity.arguments?.question, answer: (activity.result as { text?: string } | undefined)?.text,
      })).filter(item => item.answer);
      const turnContext = [
        decisions.length && `本章已确认的行动：\n${JSON.stringify(decisions)}`,
        state.rpg && chapterBudgetInstruction(draft, normalizeChapterWords(job.payload.maxWords as number)),
        previous && `本章上一轮大纲：\n${previous.outline}`,
        draft && `本章已经写出的正文：\n${draft}`,
        oldChapters.length && writingReferences(undefined, oldChapters),
        research.returned.length && `本轮已完成的工具调用及结果，直接沿用：\n${JSON.stringify(research.returned)}`,
        (job.payload.imageRequests as WritingImageRequest[] | undefined)?.length && `本章已登记的插画：\n${JSON.stringify(job.payload.imageRequests)}`,
      ].filter(Boolean).join('\n\n');
      const prompt = this.taskPrompt(job.projectId, 'architecture', {
        ...this.promptVariables(job, state), ...context.variables, context: context.text, mode: String(job.payload.mode),
        maxWords: String(normalizeChapterWords(job.payload.maxWords as number)), maxChapters: String(settings.maxChapters),
        chapterCatalog: chapterCatalog(candidates), sourceText: [writingReferences(source, []), source?.selection && `本次待替换选段：\n${source.text.slice(source.selection.start, source.selection.end)}`].filter(Boolean).join('\n\n'), turnContext,
      }, { rpg: state.rpg, chapterAnswer: answer ? JSON.stringify(answer) : undefined, extensionsCatalog: extensions?.catalog,
        illustrations: { portrait: illustrations.tools.some(tool => tool.name === 'generate_character_portrait'), cg: illustrations.tools.some(tool => tool.name === 'generate_scene_cg') }, ...illustrations.materials });
      const attempt = scope + randomUUID();
      const request = this.budget(job, provider, { ...prompt, signal, tools: [...research.tools, ...illustrations.tools],
        maxToolRounds: settings.maxToolRounds ?? (job.payload.mode === 'rpg' ? 24 : extensions?.tools.length ? 16 : 6), finalTurnOnly: true,
        onActivity: event => {
          if (extensions && event.type === 'tool_result' && event.name === 'load_extension') {
            const fresh = this.live(jobId, signal);
            fresh.payload.architectureLoads = { turnId, entries: extensions.loaded }; this.save(fresh, false);
          }
          this.writingActivity(jobId, event, signal, draft.length, attempt);
        },
      });
      const { result, output } = await this.requestCaptured(jobId, 'architecture', request, req => this.models.generateStructured(provider, req, value => parseArchitecture(value, candidates, settings.maxChapters, research.materials)), result => JSON.stringify(result.value));
      job = this.live(jobId, signal);
      const { outline, chapterKeys, materialIds } = result.value;
      plan = { baseRevisionId: job.baseRevisionId, turnId, outline: this.redact(outline), chapterKeys,
        materials: materialIds.map(id => this.redact(research.materials.get(id)!)) };
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        job.payload.writingArchitecture = plan; delete job.payload.architectureLoads; job.payload.pendingStage = 'writing'; this.save(job, false);
        this.store.outputs.update(output.id, { status: 'applied' }); this.store.db.exec('COMMIT');
      } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    }
    const byKey = new Map(context.referenceChapters.map(chapter => [chapter.key, chapter]));
    const chapters = plan.chapterKeys.map(key => {
      const chapter = byKey.get(key);
      if (!chapter) throw new HttpError('大纲指定的参考原文已不在捕获版本中', 409);
      return chapter;
    }).filter(chapter => !chapter.included && chapter.text !== source?.text);
    return { outline: plan.outline, references: [writingReferences(undefined, chapters), ...plan.materials].filter(Boolean).join('\n\n') };
  }
  private taskPrompt(projectId: string, task: PromptTask, variables: Record<string, string>, runtime: PromptRuntime = {}): ModelRequest {
    return compileTaskPrompt(this.getSettings(projectId).promptTemplates, task, variables, runtime);
  }
  /** Read-only preview: uses actual prompt and tool builders, never executes a tool or reads a work. */
  previewPrompt(input: PromptPreviewInput): PromptPreviewResult {
    const { task, templates, variables, runtime, protocol } = input;
    const extensions = task === 'architecture' ? this.extensions?.session() : undefined;
    const illustrations: { tools: ModelTool[]; materials?: Pick<PromptRuntime, 'illustrationSettings' | 'drawingStyle' | 'drawingGuidance'> } = task === 'architecture' ? this.imageTools('', runtime.illustrations ?? { portrait: false, cg: false }, input.imageSettings) : { tools: [] };
    const compiled = compileTaskPrompt(templates, task, variables, { ...runtime, extensionsCatalog: extensions?.catalog, ...illustrations.materials });
    const tools: ModelTool[] = [];
    if (task === 'architecture') tools.push(...buildWritingContext({ state: emptyState(), chapterText: () => '' }).tools, ...illustrations.tools);
    if (task === 'writing' && variables.mode === 'rpg' && runtime.rpg) tools.push(...this.rpgTools('').tools);
    if (extensions) tools.push(...extensions.tools);
    const request: ModelRequest = { ...compiled, tools, ...(task === 'writing' && variables.mode === 'rpg' ? { chapterBudget: { targetWords: normalizeChapterWords(Number(variables.maxWords)) } } : {}) };
    const body = buildRequestSnapshot({ id: 'preview', name: '提示词预览', protocol, baseUrl: 'https://preview.invalid', model: 'preview-model', maxOutputTokens: 4096, contextTokens: 2000000 }, request).body;
    const native = JSON.parse(body);
    const messages = protocol === 'openai-chat' ? native.messages : protocol === 'openai-responses' ? native.input : protocol === 'gemini'
      ? [...(native.systemInstruction ? [{ role: 'system', content: native.systemInstruction.parts.map((part: { text: string }) => part.text).join('\n\n') }] : []), ...native.contents.map((message: { role: string; parts: { text: string }[] }) => ({ role: message.role === 'model' ? 'assistant' : 'user', content: message.parts.map(part => part.text).join('\n\n') }))]
      : [...(native.system ? [{ role: 'system', content: native.system }] : []), ...native.messages.map((message: { role: string; content: string | { text: string }[] }) => ({ role: message.role, content: typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('\n\n') }))];
    const previewTools: PromptPreviewResult['tools'] = protocol === 'openai-chat' ? (native.tools ?? []).map((tool: { function: { name: string; description: string; parameters: Record<string, unknown> } }) => tool.function)
      : protocol === 'gemini' ? (native.tools?.[0]?.functionDeclarations ?? []).map((tool: { name: string; description: string; parameters?: Record<string, unknown>; parametersJsonSchema?: Record<string, unknown> }) => ({ name: tool.name, description: tool.description, parameters: tool.parametersJsonSchema ?? tool.parameters }))
      : protocol === 'claude' ? (native.tools ?? []).map((tool: { name: string; description: string; input_schema: Record<string, unknown> }) => ({ name: tool.name, description: tool.description, parameters: tool.input_schema }))
      : (native.tools ?? []).map(({ name, description, parameters }: { name: string; description: string; parameters: Record<string, unknown> }) => ({ name, description, parameters }));
    const imageDelivery = task === 'image' ? imageDeliveryPrompts(templates) : undefined;
    const imagePrompt = imageDelivery?.compose(input.imageExample?.prompt ?? '信使在雨夜的码头拾起怀表。', input.imageExample?.fromWriting ? input.imageSettings?.stylePrompt ?? '' : '', [imageDelivery.portraitLabel('示例信使')]);
    return { messages, runtimeBlocks: compiled.runtimeBlocks, tools: previewTools, body, ...(imagePrompt !== undefined ? { imagePrompt } : {}) };
  }
  private compressionSegments(source: string, provider: ProviderConfig, job: Job): string[] {
    const config = normalizePromptTemplates(this.getSettings(job.projectId).promptTemplates);
    const variables = this.promptVariables(job);
    return compressionChunks(source, provider, summaryText => compileTaskPrompt(config, 'compression', { ...variables, summaryText }));
  }
  private checkpoint(job: Job, payload: Record<string, unknown>, progress = job.progress, message = job.message) {
    return (revisionId: string, branchId: string) => { job.baseRevisionId = revisionId; job.branchId = branchId; job.payload = payload; job.progress = progress; job.message = message; this.save(job, !(job.kind === 'generate' && job.status === 'completed')); };
  }
  private outputCheckpoint(job: Job, output: ModelOutputRecord, payload: Record<string, unknown>, progress: number, message: string, local: boolean, completed = false) {
    if (local) { job.status = completed ? 'completed' : 'paused'; job.error = undefined; }
    return (revisionId: string, branchId: string) => { this.checkpoint(job, payload, completed ? job.total : progress, local && !completed ? `${message}；已暂停，可点击继续` : message)(revisionId, branchId); this.store.outputs.update(output.id, { status: 'applied', error: undefined, issues: [] }); };
  }
  private rpgTools(jobId: string, design?: { outline: string; references: string }): { tools: ModelTool[] } {
    return { tools: [{
      name: 'ask_user', description: '提交问题和 2 至 6 个选项，暂停当前写作并接收用户回答。options 中每项包含唯一 id、label 和可选 description；返回用户选中的选项或自定义回答。',
      parameters: { type: 'object', properties: { question: { type: 'string', maxLength: 3000 }, options: { type: 'array', minItems: 2, maxItems: 6, items: { type: 'object', properties: { id: { type: 'string', maxLength: 100 }, label: { type: 'string', maxLength: 500 }, description: { type: 'string', maxLength: 2000 } }, required: ['id', 'label'], additionalProperties: false } } }, required: ['question', 'options'], additionalProperties: false },
      execute: args => {
        const parsed = rpgChoiceSchema.safeParse(args);
        if (!parsed.success) return { error: '询问须包含非空问题和 2 至 6 个选项，每个选项提供唯一 id 与非空 label；请修正参数。' };
        const job = this.live(jobId); const continuation = job.payload.rpgContinuation as ModelToolContinuation | undefined;
        const pending = continuation?.pending; const call = pending?.calls[pending.nextIndex];
        if (!call || call.name !== 'ask_user') throw new HttpError('剧情选择缺少可恢复的工具上下文，请重新开始本段剧情', 409);
        const callKey = `${continuation!.round}:${pending!.nextIndex}:${call.id}`;
        if (job.payload.rpgChoiceCallKey === callKey && job.payload.rpgChoiceAnswer) return { status: 'answered', ...(job.payload.rpgChoiceAnswer as Record<string, unknown>), ...(design ? { chapterGuide: design.outline, writingReferences: design.references } : {}), message: '这是用户确认的选择。请按本轮架构指引和随附资料写下文。只按该选择继续剧情；下一个关键决定仍须询问用户。' };
        const choice: RpgChoice = { id: randomUUID(), ...parsed.data };
        job.payload.rpgChoice = choice; job.payload.rpgChoiceCallKey = callKey; delete job.payload.rpgChoiceAnswer;
        if (chapterBudgetReached(continuation!.text, normalizeChapterWords(job.payload.maxWords as number | undefined))) {
          const followingChoices = pending!.calls.slice(pending!.nextIndex + 1).flatMap(other => {
            if (other.name !== 'ask_user') return [];
            try { const value = rpgChoiceSchema.safeParse(typeof other.arguments === 'string' ? JSON.parse(other.arguments) : other.arguments); return value.success ? [{ id: randomUUID(), ...value.data }] : []; } catch { return []; }
          });
          job.payload.rpgNextChoice = { ...choice, ...(followingChoices.length ? { followingChoices } : {}) }; job.message = '本章达到目标字数，正在保存正文与章末选择'; this.save(job);
          throw new ModelChapterComplete();
        }
        job.status = 'paused'; job.message = '剧情停在选择节点，等待你的决定'; job.error = undefined; this.save(job);
        throw new ModelInteractionPause('剧情等待用户选择。');
      },
    }] };
  }
  private applyWriting(job: Job, output: ModelOutputRecord, prose: string, local: boolean) {
    if (!prose.trim()) throw new OutputValidationError([{ path: '$', message: '小说正文不能为空' }]);
    if (job.payload.mode === 'rpg' && !job.payload.rpgChoice && !job.payload.rpgChapterAnswer) throw new OutputValidationError([{ path: '$', message: 'RPG 剧情没有询问玩家的选择节点，请使用支持工具调用的写作模型并重新生成；正文已保留供作者查看' }]);
    const input = job.payload as unknown as GenerateInput; const original = job.payload.sourceChapterId ? this.store.db.prepare('SELECT text FROM chapter_texts WHERE id=?').get(String(job.payload.sourceChapterId)) : undefined; const state = this.store.state(job.branchId);
    const text = original && input.selection ? String(original.text).slice(0, input.selection.start) + prose + String(original.text).slice(input.selection.end) : prose;
    this.store.saveChapter(job.branchId, { baseRevisionId: job.baseRevisionId, title: input.title || '新章节', text }, (revisionId, branchId) => {
      const saved = this.store.revisionState(revisionId).chapters.at(-1)!;
      job.status = 'completed'; job.error = undefined;
      if (original && input.selection) this.store.shiftWritingActivityOffsets(job.id, this.redact(String(original.text).slice(0, input.selection.start)).length);
      this.store.db.prepare('INSERT INTO job_writing_drafts VALUES(?,?) ON CONFLICT(job_id) DO UPDATE SET text=excluded.text').run(job.id, text);
      this.outputCheckpoint(job, output, { ...job.payload, pendingPlotPlan: undefined, generatedChapterId: saved.id, pendingCGChapterId: (job.payload.imageRequests as WritingImageRequest[] | undefined)?.some(image => image.kind === 'cg' && image.imageId) ? saved.id : undefined, postWritingPlanning: undefined, pendingStage: undefined }, job.total, '正文已保存，资料在后台整理', local, true)(revisionId, branchId);
      this.queueExtraction(job, saved.id, local);
    }, state => {
      if (job.payload.writingAuthor) state.writingAuthor = job.payload.writingAuthor as WritingAuthor;
      else delete state.writingAuthor;
      if (job.payload.sourceReference) state.sourceReference = structuredClone(job.payload.sourceReference as StoryReference);
      if (state.rpg && job.payload.rpgNextChoice) state.rpg.nextChoice = { ...structuredClone(job.payload.rpgNextChoice as RpgChoice), jobId: job.id, chapterId: state.chapters.at(-1)!.id, maxWords: normalizeChapterWords(input.maxWords), instruction: input.instruction };
    });
    this.bindChapterImages(job, String(job.payload.generatedChapterId), local);
    this.notifyWriting(job);
    queueMicrotask(() => this.pump());
  }
  private queueExtraction(writing: Job, chapterId: string, paused: boolean, blockIndex = 0) {
    const autoTitle = writing.payload.autoTitle && !writing.payload.titleGenerated;
    const background: Job = { id: randomUUID(), projectId: writing.projectId, branchId: writing.branchId, kind: 'extract', status: paused ? 'paused' : 'queued', baseRevisionId: writing.baseRevisionId, progress: 0, total: 1, message: paused ? `正文已修复；请手动继续后台${autoTitle ? '命名与' : ''}资料整理` : `正文已保存，等待后台${autoTitle ? '命名与' : ''}资料整理`, inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now(), payload: { extractChapterId: chapterId, blockIndex, writingJobId: writing.id, ...(autoTitle ? { pendingTitleChapterId: chapterId } : {}) } };
    this.save(background);
  }
  private bindChapterImages(writing: Job, chapterId: string, paused: boolean) {
    if (!this.images?.bindWritingChapter) return;
    try {
      const bound = this.images.bindWritingChapter(writing.id, writing.branchId, writing.baseRevisionId, chapterId, revisionId => {
        writing.baseRevisionId = revisionId; delete writing.payload.pendingCGChapterId; this.save(writing, false);
        for (const extraction of this.jobsInternal(writing.projectId).filter(job => job.kind === 'extract' && job.payload.writingJobId === writing.id && ['queued', 'paused'].includes(job.status))) {
          extraction.baseRevisionId = revisionId; this.save(extraction);
        }
        // Same transaction as the image references: neither can survive alone.
        this.queueImagePlacement(writing, chapterId, paused);
      });
      if (!bound) { this.queueImagePlacement(writing, chapterId, paused); delete writing.payload.pendingCGChapterId; this.save(writing, false); }
    } catch (error) {
      Object.assign(writing, this.get(writing.id));
      writing.payload.imageError = this.redact(error instanceof Error ? error.message : '插画章节关联失败'); this.save(writing, false);
    }
  }
  private queueImagePlacement(writing: Job, chapterId: string, paused: boolean) {
    const state = this.store.state(writing.branchId);
    const imageIds = this.store.images.all(writing.projectId).filter(image => image.branchId === writing.branchId && image.writingJobId === writing.id && image.kind === 'cg' && image.chapterId === chapterId && image.bindingStatus === 'bound' && image.placementStatus === 'pending' && state.imageIds?.includes(image.id)).map(image => image.id);
    if (!imageIds.length || this.jobsInternal(writing.projectId).some(job => job.kind === 'image-placement' && job.payload.writingJobId === writing.id)) return;
    const job: Job = { id: randomUUID(), projectId: writing.projectId, branchId: writing.branchId, kind: 'image-placement', status: paused ? 'paused' : 'queued', baseRevisionId: writing.baseRevisionId, progress: 0, total: imageIds.length, message: paused ? '插画已关联章节；请手动继续匹配位置' : '等待根据场景描述匹配插画位置', inputTokens: 0, outputTokens: 0, createdAt: now(), updatedAt: now(), payload: { placementChapterId: chapterId, imageIds, writingJobId: writing.id } };
    this.save(job);
  }
  private assertPlacementCurrent(job: Job) {
    const chapterId = String(job.payload.placementChapterId ?? '');
    const state = this.store.state(job.branchId);
    const base = this.store.revisionState(job.baseRevisionId);
    if (!chapterId || !base.chapters.some(chapter => chapter.id === chapterId) || !state.chapters.some(chapter => chapter.id === chapterId)) throw new HttpError('插画对应的章节版本已经变化，定位结果未写入', 409);
    if (this.store.getBranch(job.branchId).projectId !== job.projectId) throw new HttpError('插画定位的作品关联无效', 409);
  }
  private async placeChapterImages(jobId: string, signal: AbortSignal) {
    let job = this.live(jobId); const chapterId = String(job.payload.placementChapterId);
    const chapter = this.store.chapter(job.branchId, chapterId); const paragraphs = sceneParagraphs(chapter.text);
    const state = this.store.state(job.branchId);
    const ids = (job.payload.imageIds as string[]).filter(id => {
      const image = this.store.images.get(id);
      return image?.branchId === job.branchId && image.chapterId === chapterId && state.imageIds?.includes(id) && !state.imagePlacements?.[id];
    });
    if (!ids.length) { job.status = 'completed'; job.progress = job.total; job.message = '插画位置已由作者指定或图片已移除，无需自动匹配'; this.save(job); return; }
    const scenes = ids.map(id => ({ id, sceneDescription: this.store.images.get(id)!.sceneDescription! }));
    const provider = this.provider('imagePlacement', job.projectId);
    job.message = '正在根据场景描述匹配 CG 位置'; this.save(job);
    const request = this.budget(job, provider, { ...scenePlacementRequest(chapter.text, scenes, this.getSettings(job.projectId).promptTemplates), signal });
    const { result, output } = await this.requestCaptured(jobId, 'image-placement', request, req => this.models.generateStructured(provider, req, value => parseScenePlacements(value, ids, paragraphs.length)), result => JSON.stringify(result.value), chapterId);
    job = this.live(jobId);
    for (const placement of result.value.placements) {
      // Removing a single image while matching should not prevent other images from binding.
      const current = this.store.state(job.branchId);
      if (!current.imageIds?.includes(placement.imageId) || current.imagePlacements?.[placement.imageId]) continue;
      const paragraph = placement.paragraph === null ? undefined : paragraphs[placement.paragraph - 1];
      this.images?.applyScenePlacement?.(placement.imageId, chapterId, paragraph ? { start: paragraph.start, end: paragraph.end } : undefined);
    }
    this.store.outputs.update(output.id, { status: 'applied', error: undefined, issues: [] });
    job = this.live(jobId); job.status = 'completed'; job.progress = job.total; delete job.payload.pendingStage;
    job.message = result.value.placements.some(row => row.paragraph === null) ? '匹配完成；部分插画仅关联章节，未找到可靠位置' : '插画位置已匹配'; this.save(job);
  }
  private applyGeneratedTitle(job: Job, output: ModelOutputRecord, title: string, local: boolean) {
    if (!output.chapterId || job.payload.pendingTitleChapterId !== output.chapterId) throw new HttpError('章节命名进度已经变化', 409);
    const chapter = this.store.chapter(job.branchId, output.chapterId);
    const writing = this.get(String(job.payload.writingJobId));
    if (writing.branchId !== job.branchId || writing.projectId !== job.projectId || writing.payload.generatedChapterId !== chapter.id || !writing.payload.autoTitle || writing.payload.titleGenerated) throw new HttpError('章节命名任务已失效', 409);
    const checkpoint = this.outputCheckpoint(job, output, { ...job.payload, pendingTitleChapterId: undefined, pendingStage: undefined }, job.progress, '章节名已保存，等待资料整理', local);
    const saveTitle = (revisionId: string, branchId: string) => {
      checkpoint(revisionId, branchId);
      writing.payload.title = title; writing.payload.titleGenerated = true; this.save(writing, false);
    };
    if (chapter.title === title) this.store.commit(job.branchId, job.baseRevisionId, this.store.state(job.branchId), '确认章节名称', saveTitle);
    else this.store.updateChapterTitles(job.branchId, job.baseRevisionId, [{ chapterId: chapter.id, originalTitle: chapter.title, title }], saveTitle, '自动命名章节');
    this.notifyWriting(writing);
  }
  private async nameChapter(jobId: string, chapterId: string, signal: AbortSignal) {
    const job = this.live(jobId); const chapter = this.store.chapter(job.branchId, chapterId); const provider = this.provider('writing', job.projectId);
    job.message = '正文已保存，正在根据本章内容生成章节名'; this.save(job);
    const request = this.budget(job, provider, { ...chapterNamingRequest(chapter.text, this.getSettings(job.projectId).promptTemplates), signal });
    const { result, output } = await this.requestCaptured(jobId, 'chapter-title', request, req => this.models.generateStructured(provider, req, parseGeneratedChapterTitle), result => JSON.stringify(result.value), chapterId);
    this.applyGeneratedTitle(this.live(jobId), output, result.value.title, false);
  }
  private imageTools(jobId: string, preview?: PromptRuntime['illustrations'], previewSettings?: ImageSettings): { tools: ModelTool[]; materials?: Pick<PromptRuntime, 'illustrationSettings' | 'drawingStyle' | 'drawingGuidance'> } {
    const settings = preview ? previewSettings ?? this.getSettings().imageSettings : this.getSettings(this.get(jobId).projectId).imageSettings;
    const config = { ...normalizeImageSettings(settings), ...(preview ? { autoPortrait: preview.portrait, autoCG: preview.cg } : {}) };
    if (!preview && (!this.images || !('providerId' in config) || !config.providerId || !config.model)) return { tools: [] };
    const tools: ModelTool[] = [];
    const register = (request: WritingImageRequest) => {
      const live = this.live(jobId);
      const requests = (live.payload.imageRequests ?? []) as WritingImageRequest[];
      const state = this.store.state(live.branchId);
      if (request.reuseImageId) {
        const found = findEntitiesByName(state, request.name!, 'character');
        const selected = this.store.images.get(request.reuseImageId);
        if (found.length !== 1 || selected?.kind !== 'portrait' || selected.status !== 'completed' || !selected.entityId || imageEntity(state, selected.entityId)?.id !== found[0].id || !this.store.images.visible(selected, state, true) || !this.store.images.content(selected.id)) throw new HttpError('所选立绘必须是当前故事线中该人物已完成的版本');
      }
      const portraitKey = (name = '') => { const found = findEntitiesByName(state, name, 'character'); return found.length === 1 ? found[0].id : name; };
      if (requests.some(previous => previous.kind === request.kind && (request.kind === 'portrait' ? portraitKey(previous.name) === portraitKey(request.name) : previous.sceneDescription === request.sceneDescription && previous.prompt === request.prompt))) return { status: 'requested', message: '同一人物或场景已登记，未重复创建生图任务。' };
      if (requests.length >= 12) throw new HttpError('本章最多接受 12 个自动生图请求，请完成正文后由作者补充。');
      // Persist the owner link before the deferred image pump runs; never await pixels here.
      let imageId: string | undefined;
      try { if (!request.reuseImageId) imageId = this.images?.generateDuringWriting?.(live, request)?.id; }
      catch (error) { live.payload.imageError = this.redact(error instanceof Error ? error.message : '自动插画启动失败'); }
      live.payload.imageRequests = [...requests, { ...request, ...(imageId ? { imageId } : {}) }]; this.save(live);
      if (request.reuseImageId) return { status: 'requested', imageId: request.reuseImageId, message: '立绘版本选择已登记，正文和资料确认后启用；本章 CG 可使用此版本作为参考，不生成新立绘。' };
      return { status: 'requested', ...(imageId ? { imageId } : {}), message: '生图请求已登记，图片尚未关联正文；requested 不表示图片已完成。' };
    };
    if (config.autoPortrait) tools.push({ name: 'generate_character_portrait', description: '登记一张人物立绘生成请求。name 为人物姓名或别名，description 为当前外观、衣着及变化描述，updateExisting=true 表示更新已有立绘并在成功关联后启用。返回 requested 和可用的 imageId；requested 表示请求已登记，不表示图片已完成。', parameters: { type: 'object', properties: { name: { type: 'string', description: '人物姓名或已有别名' }, description: { type: 'string', description: '人物当前外观、衣着及变化描述' }, updateExisting: { type: 'boolean', description: '更新已有立绘，成功后自动启用新版本；省略或 false 时只补充缺失立绘。' } }, required: ['name', 'description'], additionalProperties: false }, execute: args => {
      const value = z.object({ name: z.string().trim().min(1).max(300), description: z.string().trim().min(1).max(6000), updateExisting: z.boolean().optional() }).strict().parse(args);
      return register({ kind: 'portrait', ...value });
    } });
    if (config.autoPortrait) tools.push({ name: 'select_character_portrait', description: '登记本章要启用的已有立绘版本。name 为人物姓名或别名，imageId 来自本次绘图设置的人物立绘版本目录。返回 requested，正文和资料确认后应用，不生成新图片。', parameters: { type: 'object', properties: { name: { type: 'string', description: '人物姓名或已有别名' }, imageId: { type: 'string', description: '该人物在当前故事线中已完成的立绘图片标识' } }, required: ['name', 'imageId'], additionalProperties: false }, execute: args => {
      const value = z.object({ name: z.string().trim().min(1).max(300), imageId: z.string().trim().min(1).max(300) }).strict().parse(args);
      return register({ kind: 'portrait', name: value.name, description: '', reuseImageId: value.imageId });
    } });
    if (config.autoCG) {
      tools.push({ name: 'generate_scene_cg', description: '登记一张绑定本章的场景插画请求。prompt 为画面提示词，sceneDescription 为用于正文完成后匹配位置的场景描述。返回 requested 和可用的 imageId；rejected/error 表示请求未被接受，requested 不表示图片已完成。', parameters: { type: 'object', properties: {
        prompt: { type: 'string', description: '单一画面的绘图提示词，包含主体、外貌衣着、动作、环境、光线和构图。' },
        sceneDescription: { type: 'string', description: '用于匹配正文位置的场景描述，说明人物、地点、动作及事件，无须引用原文。' },
        referenceNames: { type: 'array', items: { type: 'string' }, maxItems: 16, description: '画面使用的已有立绘人物姓名或别名；空数组表示不用人物参考。' },
        parameters: { type: 'object', description: '画布参数建议。可用值见本次绘图设置。', properties: { size: { type: 'string' }, aspectRatio: { type: 'string' }, imageSize: { type: 'string', enum: ['512', '1K', '2K', '4K'] }, width: { type: 'integer' }, height: { type: 'integer' } }, additionalProperties: false },
      }, required: ['prompt', 'sceneDescription'], additionalProperties: false }, execute: args => {
        // Older saved conversations may still submit the former description field.
        const value = z.object({ prompt: z.string().trim().min(1).max(20000).optional(), sceneDescription: z.string().trim().min(1).max(20000).optional(), description: z.string().trim().min(1).max(6000).optional(), sourceText: z.string().trim().min(1).max(10000).optional(), referenceNames: z.array(z.string().trim().min(1).max(300)).max(16).optional(), parameters: imageParametersSchema.optional() }).strict().refine(value => value.prompt || value.description, '请提供完整绘图提示词').refine(value => value.sceneDescription || value.sourceText || value.description, '请提供场景描述').parse(args);
        return register({ kind: 'cg', description: value.prompt ?? value.description!, sceneDescription: value.sceneDescription ?? value.description ?? value.sourceText!, sourceText: value.sourceText, ...(value.prompt ? { prompt: value.prompt, ...(value.referenceNames ? { referenceNames: value.referenceNames } : {}), ...(value.parameters ? { parameters: value.parameters } : {}) } : {}) });
      } });
    }
    if (!tools.length) return { tools };
    const caps = imageModelCapabilities(config);
    const configured = (value: string | number | undefined) => value === 'auto' ? '自动选择' : value === undefined || value === '' ? '未指定' : `固定为 ${value}`;
    const legacySize = config.size !== 'auto' ? config.size.split('x').map(Number) : undefined;
    const inheritedRatio = !config.aspectRatio && config.size !== 'auto' ? ({ '1024x1024': '1:1', '1024x1536': '2:3', '1536x1024': '3:2' } as Record<string, string>)[config.size] : undefined;
    const ratio = config.aspectRatio || inheritedRatio || 'auto';
    const resolution = config.imageSize || (caps.imageSizes.includes('1K') ? '1K' : caps.imageSizes[0]);
    const state = !preview && config.autoPortrait ? this.store.state(this.get(jobId).branchId) : undefined;
    const portraits = state ? (state.imageIds ?? []).flatMap(id => {
      const image = this.store.images.get(id); const entity = image?.entityId ? imageEntity(state, image.entityId) : undefined;
      return image?.kind === 'portrait' && image.status === 'completed' && entity && this.store.images.content(image.id) ? [{ name: entity.name, imageId: image.id, active: this.store.images.active(image, state), appearance: image.material ?? image.prompt }] : [];
    }) : [];
    const settingsText = [
      `人物参考图：${config.useCharacterReferences === false ? '关闭' : caps.referenceMode === 'none' ? '当前模型不支持' : '启用'}`,
      ...(portraits.length ? [`人物立绘版本（active 为当前启用状态；appearance 是绘制时的形象资料，可选择已有版本或请求更新）：\n${JSON.stringify(portraits)}`] : []),
      `画布参数形式：${{ size: '尺寸', 'aspect-ratio': '画幅比例', 'width-height': '宽度和高度' }[caps.dimensionMode]}`,
      ...(caps.dimensionMode === 'size' ? [`尺寸 size：${configured(config.size)}`, ...(caps.sizes.length ? [`可选尺寸：${caps.sizes.filter(size => size !== 'auto').join('、')}`] : [])] : []),
      ...(caps.dimensionMode === 'aspect-ratio' ? [`画幅比例 aspectRatio：${configured(ratio)}${inheritedRatio ? `（由已保存尺寸 ${config.size} 换算）` : ''}`] : []),
      ...(caps.aspectRatios.length ? [`可选画幅比例：${caps.aspectRatios.join('、')}`] : []),
      ...(caps.imageSizes.length ? [`分辨率 imageSize：${configured(resolution)}${!config.imageSize ? '（模型默认值）' : ''}`, `可选分辨率：${caps.imageSizes.join('、')}`] : []),
      ...(caps.customSize ? [
        ...(caps.dimensionMode === 'width-height' ? [`宽度 width：${configured(config.width ?? legacySize?.[0] ?? 'auto')}；高度 height：${configured(config.height ?? legacySize?.[1] ?? 'auto')}`] : []),
        `宽高范围：${caps.minDimension} 至 ${caps.maxDimension} 像素；须为 ${caps.dimensionMultiple} 的整数倍`,
        ...(caps.minPixels ? [`最少总像素：${caps.minPixels}`] : []), ...(caps.maxPixels ? [`最多总像素：${caps.maxPixels}`] : []),
        ...(caps.maxAspectRatio ? [`最大长宽比：${caps.maxAspectRatio}`] : []),
      ] : []),
    ].join('\n');
    return { tools, materials: { illustrationSettings: settingsText, drawingStyle: config.stylePrompt.trim() || '未额外指定', drawingGuidance: config.promptSystemPrompt?.trim() } };
  }

  private illustrateChapter(job: Job, chapterId: string) {
    if (!this.images || !job.payload.writingJobId || job.payload.imagesRequestedFor === chapterId) return;
    const writing = this.get(String(job.payload.writingJobId));
    const oldIds = new Set((writing.payload.imageStartingEntityIds ?? []) as string[]);
    const newIds = this.store.state(job.branchId).entities.filter(entity => entity.kind === 'character' && !entity.mergedInto && !oldIds.has(entity.id)).map(entity => entity.id);
    try {
      const checkpoint = (revisionId: string) => {
        job.baseRevisionId = revisionId; job.payload.imagesRequestedFor = chapterId;
        delete job.payload.pendingIllustrationChapterId; this.save(job);
      };
      // Image references and the extraction checkpoint commit in the same transaction.
      this.images.generateAutomatic(job.branchId, job.baseRevisionId, chapterId, (writing.payload.imageRequests ?? []) as WritingImageRequest[], newIds, checkpoint);
      if (job.payload.pendingIllustrationChapterId || job.payload.imagesRequestedFor !== chapterId) checkpoint(this.store.getBranch(job.branchId).revisionId);
    } catch (error) {
      // Images must never undo successfully saved prose or force another text-model request.
      // The SQL transaction may have rolled back after a checkpoint mutated this object.
      Object.assign(job, this.get(job.id));
      job.payload.imageError = this.redact(error instanceof Error ? error.message : '自动插画登记失败');
      delete job.payload.pendingIllustrationChapterId;
      this.save(job);
    }
  }
  private applyCompression(job: Job, output: ModelOutputRecord, text: string) {
    const work = job.payload.compressionWork as CompressionWork | undefined;
    const source = (work?.chunks[work.index] ?? String(job.payload.summarySource ?? '')).trim();
    const candidate = text.trim();
    if (!candidate || estimateTokens(candidate) >= estimateTokens(source)) throw new OutputValidationError([{ path: 'text', message: '本段压缩摘要必须非空且比对应原始片段更短；请缩短候选后重新验证' }]);
    if (work && (work.index >= work.chunks.length || output.blockIndex !== work.completed)) throw new OutputValidationError([{ path: '$', message: '摘要压缩片段进度已经变化，此输出只能查看' }]);
    const manual = job.status !== 'running';
    job.payload = { ...job.payload, pendingStage: undefined };
    if (work) {
      const updated = { ...work, index: work.index + 1, results: [...work.results, candidate], completed: work.completed + 1 };
      job.payload.compressionWork = updated; job.progress = updated.completed;
      job.status = manual ? 'paused' : 'running'; job.message = `已保存第 ${work.pass + 1} 轮压缩片段 ${updated.index}/${updated.chunks.length}${manual ? '；请继续处理其余片段' : ''}`; job.error = undefined;
    } else {
      // A candidate from a pre-release single-request job is still confirmable.
      job.payload.compressionText = candidate; job.status = 'completed'; job.progress = job.total; job.message = '摘要压缩候选已生成，等待作者确认'; job.error = undefined;
    }
    this.store.db.exec('BEGIN IMMEDIATE');
    try { this.store.outputs.update(output.id, { status: 'applied', error: undefined, issues: [] }); this.save(job); this.store.db.exec('COMMIT'); }
    catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    if (work && (job.payload.compressionWork as CompressionWork).index === work.chunks.length) this.finishCompressionPass(job);
  }
  private finishCompressionPass(job: Job) {
    const work = job.payload.compressionWork as CompressionWork;
    const combined = work.results.join('\n\n'); const provider = this.provider('planning', job.projectId);
    const nextChunks = this.compressionSegments(combined, provider, job);
    if (work.chunks.length === 1 || (work.pass + 1 >= MAX_COMPRESSION_PASSES && nextChunks.length === 1)) {
      if (estimateTokens(combined) >= estimateTokens(String(job.payload.summarySource ?? ''))) throw new HttpError('最终压缩候选没有比完整原摘要更短，请重新生成压缩候选');
      job.payload = { ...job.payload, compressionText: combined, pendingStage: undefined }; job.status = 'completed'; job.progress = job.total; job.message = '摘要压缩候选已生成，等待作者确认'; job.error = undefined; this.save(job); return;
    }
    if (work.pass + 1 >= MAX_COMPRESSION_PASSES) throw new HttpError(`摘要压缩已完成 ${MAX_COMPRESSION_PASSES} 轮，合并候选仍超出摘要压缩模型的上下文；已完成片段保留，请提高摘要压缩模型上下文上限后继续，或重新创建压缩任务`);
    job.payload = { ...job.payload, compressionWork: { pass: work.pass + 1, chunks: nextChunks, index: 0, results: [], completed: work.completed } satisfies CompressionWork, pendingStage: undefined };
    job.total = work.completed + nextChunks.length; job.message = `准备第 ${work.pass + 2} 轮${nextChunks.length === 1 ? '合并' : '分段'}压缩`; this.save(job);
  }
  summaryCompression(jobId: string) {
    const job = this.get(jobId); if (job.payload.purpose !== 'compress-summary' || job.status !== 'completed') throw new HttpError('压缩摘要尚未生成完成', 409);
    return { text: String(job.payload.compressionText ?? ''), chapterIds: job.payload.summaryChapterIds as string[], baseRevisionId: job.baseRevisionId };
  }
  confirmSummaryCompression(branchId: string, input: { baseRevisionId: string; jobId: string; text: string }) {
    this.store.assertVersion(branchId, input.baseRevisionId); const job = this.get(input.jobId); const proposal = this.summaryCompression(job.id);
    if (job.branchId !== branchId || proposal.baseRevisionId !== input.baseRevisionId) throw new HttpError('候选摘要对应的故事版本已变化，请重新生成候选', 409);
    const state = this.store.state(branchId);
    if (state.chapters.map(chapter => chapter.id).join('|') !== proposal.chapterIds.join('|')) throw new HttpError('摘要对应章节已变化', 409);
    if (!input.text.trim() || estimateTokens(input.text) >= estimateTokens(String(job.payload.summarySource ?? ''))) throw new HttpError('确认的压缩摘要必须非空且比原摘要更短');
    state.outline.summaryCompression = { text: input.text.trim(), chapterIds: proposal.chapterIds };
    return this.store.commit(branchId, input.baseRevisionId, state, '作者确认压缩剧情摘要');
  }
  private async compressSummary(jobId: string, signal: AbortSignal) {
    let job = this.live(jobId);
    if (!job.payload.compressionWork) {
      const state = this.store.state(job.branchId);
      if (!state.chapters.length || state.chapters.some(chapter => chapter.status !== 'ready' || !chapter.summary.trim())) throw new HttpError('请先完成所有章节的剧情摘要整理');
      const source = state.chapters.map(chapter => `${chapter.title}\n${chapter.summary}`).join('\n\n');
      const chunks = this.compressionSegments(source, this.provider('planning', job.projectId), job);
      job.payload = { ...job.payload, summarySource: source, summaryChapterIds: state.chapters.map(chapter => chapter.id), compressionWork: { pass: 0, chunks, index: 0, results: [], completed: 0 } satisfies CompressionWork };
      job.total = chunks.length; job.progress = 0; this.save(job);
    }
    for (;;) {
      job = this.live(jobId); const work = job.payload.compressionWork as CompressionWork;
      if (work.index === work.chunks.length) { this.finishCompressionPass(job); if (job.status === 'completed') return; continue; }
      const provider = this.provider('planning', job.projectId);
      job.message = `第 ${work.pass + 1} 轮压缩片段 ${work.index + 1}/${work.chunks.length}`; this.save(job);
      const request = this.budget(job, provider, { ...this.taskPrompt(job.projectId, 'compression', { ...this.promptVariables(job), summaryText: work.chunks[work.index] }), signal });
      const { result, output } = await this.requestCaptured(jobId, 'compression', request, req => this.models.generateStructured(provider, req, value => z.object({ text: z.string().min(1) }).parse(value)), result => JSON.stringify(result.value), undefined, work.completed);
      this.applyCompression(this.live(jobId), output, result.value.text);
      if (this.get(jobId).status === 'completed') return;
    }
  }
  private applyExtracted(job: Job, output: ModelOutputRecord, input: unknown, local: boolean) {
    if (!output.chapterId || output.blockIndex === undefined) throw new OutputValidationError([{ path: '$', message: '输出缺少绑定的章节或片段位置' }]);
    const chapter = this.store.chapter(job.branchId, output.chapterId); const blocks = splitBlocks(chapter.text);
    if (output.blockIndex >= blocks.length) throw new OutputValidationError([{ path: '$', message: '绑定的章节片段不存在' }]);
    const normalized = normalizeExtraction(input, blocks[output.blockIndex]);
    this.store.outputs.update(output.id, { normalizedText: this.redact(normalized.normalizedText), adjustments: normalized.adjustments.map(issue => ({ ...issue, ...(issue.quote !== undefined ? { quote: this.redact(issue.quote) } : {}), ...(issue.sourceText !== undefined ? { sourceText: this.redact(issue.sourceText) } : {}) })) });
    if (!normalized.value) throw new OutputValidationError(normalized.issues);
    const value = normalized.value;
    const complete = output.blockIndex === blocks.length - 1;
    let payload: Record<string, unknown> = { ...job.payload, extractChapterId: output.chapterId, blockIndex: output.blockIndex + 1, pendingStage: undefined, extractionRetry: undefined }; let progress = job.progress; let finished = false;
    if (complete && this.images && job.payload.writingJobId) payload.pendingIllustrationChapterId = output.chapterId;
    if (local && complete) {
      if (job.kind === 'import') { const next = Number(job.payload.importIndex ?? 0) + 1; progress = next; payload = { ...payload, importIndex: next, importCurrentChapterId: undefined, extractChapterId: undefined, blockIndex: 0 }; finished = next >= job.total; }
      else if (job.kind === 'generate') { progress = job.total; finished = true; }
      else { progress++; finished = job.payload.targetChapterId === output.chapterId || this.store.state(job.branchId).chapters.every(c => c.id === output.chapterId || c.status === 'ready'); }
    }
    this.store.applyExtraction(job.branchId, job.baseRevisionId, output.chapterId, value, complete, this.outputCheckpoint(job, output, payload, progress, complete ? '本章资料已保存' : `已保存片段 ${output.blockIndex + 1}/${blocks.length}`, local, finished));
    if (complete) this.illustrateChapter(job, output.chapterId);
  }
  private async extractChapter(jobId: string, chapterId: string, signal: AbortSignal) {
    let job = this.live(jobId); const chapter = this.store.chapter(job.branchId, chapterId); const blocks = splitBlocks(chapter.text); let blockIndex = job.payload.extractChapterId === chapterId ? Number(job.payload.blockIndex ?? 0) : 0;
    for (; blockIndex < blocks.length; blockIndex++) {
      let lastFailure: unknown;
      for (;;) {
        job = this.live(jobId); const provider = this.provider('extraction', job.projectId); const state = this.store.state(job.branchId);
        const capturedState = this.store.readingState(job.branchId, chapterId, false);
        const context = extractionContext(capturedState, blocks[blockIndex]);
        const extractionIndexText = extractionContext(capturedState, blocks[blockIndex], 'text');
        const retry = job.payload.extractionRetry as { chapterId?: string; blockIndex?: number; failedAttempts?: number } | undefined;
        const failedAttempts = retry?.chapterId === chapterId && retry.blockIndex === blockIndex ? Number(retry.failedAttempts ?? 0) : 0;
        const retryConfig = normalizeTaskSettings(this.getSettings(job.projectId).taskSettings).extraction;
        if (failedAttempts && (!retryConfig.autoRetry || failedAttempts > retryConfig.maxRetries)) throw lastFailure ?? new HttpError('资料提取自动重试已关闭或次数已用完，请检查设置后手动继续');
        const message = `整理「${chapter.title}」片段 ${blockIndex + 1}/${blocks.length}`;
        job.message = failedAttempts ? `${message}；正在第 ${failedAttempts} 次自动重试` : message; this.save(job);
        // Configuration and context-budget failures require an author change, not another request.
        const request = this.budget(job, provider, { ...this.taskPrompt(job.projectId, 'extraction', { ...this.promptVariables(job, state), context, extractionIndexText, chapterTitle: chapter.title, blockText: blocks[blockIndex].text }, { extractionOutputMode: retryConfig.outputMode }), signal });
        validateProviderOptions(provider, request.maxOutputTokens);
        let url: URL;
        try { url = new URL(provider.baseUrl); } catch { throw new HttpError('模型服务地址无效，请填写完整的 HTTP 或 HTTPS 地址。'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new HttpError('模型服务地址仅支持 HTTP/HTTPS，且不能在地址中包含用户名或密码。');
        const previousOutputId = job.payload.lastOutputId; let receivedResult = false;
        try {
          const { result, output } = await this.requestCaptured(jobId, 'extraction', request, req => this.models.generateStructured<unknown>(provider, req, value => value), result => JSON.stringify(result.value), chapterId, blockIndex);
          receivedResult = true;
          this.applyExtracted(this.live(jobId), output, result.value, false);
          break;
        } catch (error) {
          lastFailure = error;
          job = this.get(jobId);
          // Every returned failure has its own charge, including the final failed attempt.
          if (error instanceof ModelOutputError) {
            job.inputTokens += error.inputTokens || Number(job.payload.lastRequestInputEstimate ?? 0); job.outputTokens += error.outputTokens || Number(job.payload.lastRequestOutputLimit ?? 0);
            if (!error.inputTokens || !error.outputTokens) job.payload.usageEstimated = true;
            this.chargedExtractionErrors.add(error); this.save(job);
          }
          const output = job.payload.lastOutputId && job.payload.lastOutputId !== previousOutputId ? this.store.outputs.get(String(job.payload.lastOutputId)) : undefined;
          if (output && output.status !== 'applied') this.failOutput(output, error);
          if (this.closed || signal.aborted || job.status !== 'running') throw error;
          this.live(jobId);
          const config = normalizeTaskSettings(this.getSettings(job.projectId).taskSettings).extraction;
          const attempts = failedAttempts + 1;
          job.payload.extractionRetry = { chapterId, blockIndex, failedAttempts: attempts }; this.save(job);
          const nonRetryable = error instanceof HttpError && !(error instanceof OutputValidationError)
            || error instanceof Error && this.nonRetryableExtractionErrors.has(error)
            || receivedResult && !(error instanceof OutputValidationError)
            || error instanceof Error && error.name === 'AbortError'
            || output?.httpStatus !== undefined && output.httpStatus >= 400 && output.httpStatus < 500 && ![408, 429].includes(output.httpStatus);
          if (!config.autoRetry || attempts > config.maxRetries || nonRetryable) throw error;
          job.message = `${message}；等待第 ${attempts}/${config.maxRetries} 次自动重试`; this.save(job);
          await this.waitExtractionRetry(jobId, signal, config.retryDelayMs);
          if (!normalizeTaskSettings(this.getSettings(job.projectId).taskSettings).extraction.autoRetry) throw error;
        }
      }
    }
  }
  private async waitExtractionRetry(jobId: string, signal: AbortSignal, delayMs: number): Promise<void> {
    if (signal.aborted) throw new DOMException('任务已停止', 'AbortError');
    await new Promise<void>((resolve, reject) => {
      const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
      const timer = setTimeout(finish, delayMs);
      const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('任务已停止', 'AbortError')); };
      signal.addEventListener('abort', abort, { once: true });
    });
    this.live(jobId);
  }
  private async run(jobId: string, controller: AbortController) {
    let job = this.get(jobId); const startingOutputId = job.payload.lastOutputId; job.status = 'running'; job.message = '正在处理'; this.save(job);
    try {
      this.live(jobId);
      if (job.kind === 'image-placement') { await this.placeChapterImages(jobId, controller.signal); return; }
      if (job.kind === 'plan') {
        if (job.payload.purpose === 'compress-summary') { await this.compressSummary(jobId, controller.signal); return; }
        throw new HttpError('剧情规划功能已移除', 410);
      }
      if (job.kind === 'generate') {
        // Completed prose owns an independent extraction job; tool continuations do not regenerate it.
        if (job.payload.generatedChapterId) {
          const chapter = this.store.chapter(job.branchId, String(job.payload.generatedChapterId));
          this.store.db.exec('BEGIN IMMEDIATE');
          try {
            job.status = 'completed'; job.progress = job.total; job.message = '正文已保存，资料在后台整理'; job.error = undefined;
            delete job.payload.postWritingPlanning; delete job.payload.pendingPlotPlan; delete job.payload.pendingStage;
            this.store.db.prepare('INSERT OR IGNORE INTO job_writing_drafts VALUES(?,?)').run(job.id, chapter.text); this.save(job, false);
            if (chapter.status !== 'ready' && !this.jobsInternal(undefined, true).some(other => other.branchId === job.branchId && other.kind === 'extract')) this.queueExtraction(job, chapter.id, false, job.payload.extractChapterId === chapter.id ? Number(job.payload.blockIndex ?? 0) : 0);
            this.store.db.exec('COMMIT');
          } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
          this.bindChapterImages(job, chapter.id, false);
          this.notifyWriting(job); return;
        }
        const input = job.payload as unknown as GenerateInput;
        const state = this.store.state(job.branchId); const provider = { ...this.provider('writing', job.projectId), stream: true };
        const writingSettings = normalizeTaskSettings(this.getSettings(job.projectId).taskSettings).writing;
        const aliases = (job.payload.writingLookupAliases ?? job.payload.rpgLookupAliases) as Record<string, string> | undefined;
        const context = buildWritingContext({ state, premise: state.premise ?? this.store.getProject(job.projectId).premise, chapterText: id => this.store.chapter(job.branchId, id).text, original: this.writingReference(job), lookupAliases: aliases, recentChapterCount: writingSettings.recentChapterCount });
        const original = job.payload.sourceChapterId && !input.regenerate ? this.store.db.prepare('SELECT data,text FROM chapter_texts WHERE id=?').get(String(job.payload.sourceChapterId)) : undefined;
        const selected = original ? input.selection ? String(original.text).slice(input.selection.start, input.selection.end) : String(original.text) : undefined;
        const rewriteSource: RewriteSource | undefined = original ? { chapterId: String(job.payload.sourceChapterId), title: String(job.payload.sourceChapterTitle ?? JSON.parse(String(original.data)).title), text: String(original.text), selection: input.selection } : undefined;
        const savedRpg = input.mode === 'rpg' ? job.payload.rpgContinuation as ModelToolContinuation | undefined : undefined;
        // Old RPG conversations declared research and image tools. Start a fresh writing request with their draft and confirmed action.
        const continuation = job.payload.rpgWritingOnly ? savedRpg : undefined;
        const recovery = job.payload.writingRecovery;
        const savedDraft = savedRpg ? this.restoreRpgDraft(jobId, savedRpg, controller.signal) : this.writingDraft(jobId);
        const draft = savedRpg && recovery === 'retry' ? savedRpg.text : recovery === 'retry' ? savedDraft.slice(0, Number(job.payload.rpgTurnStart ?? 0)) : savedDraft;
        const resumeDraft = draft.trim() && (recovery === 'resume' || !continuation) ? this.redact(draft) : undefined;
        if (recovery === 'retry' && draft !== savedDraft) this.store.db.prepare('UPDATE job_writing_drafts SET text=? WHERE job_id=?').run(draft, jobId);
        if (recovery && continuation) job.payload.rpgChargedUsage = { inputTokens: continuation.inputTokens, outputTokens: continuation.outputTokens };
        delete job.payload.writingRecovery;
        job.payload.imageStartingEntityIds ??= state.entities.map(entity => entity.id);
        job.payload.imageRequests ??= [];
        this.save(job, false);
        const design = await this.designChapter(jobId, context, rewriteSource, this.redact(draft), controller.signal);
        job = this.live(jobId, controller.signal);
        if (recovery === 'retry' && input.mode !== 'rpg') {
          this.store.clearWritingActivities(jobId);
          delete job.payload.writingActivityScope;
        }
        this.emitWriting(job.id, this.writingSnapshot(job.id));
        job.message = draft ? '正在依据本轮大纲从正文末尾续写' : '正在依据大纲流式生成正文';
        if (savedRpg && !continuation) {
          delete job.payload.rpgContinuation; delete job.payload.rpgChargedUsage;
          job.payload.rpgTurnStart = savedRpg.text.length;
        }
        this.save(job);
        const rpg = input.mode === 'rpg' && state.rpg ? this.rpgTools(jobId, design) : { tools: [] };
        const answer = job.payload.rpgChoiceAnswer ? { question: (job.payload.rpgChoice as RpgChoice)?.question, answer: job.payload.rpgChoiceAnswer, priorAnswers: job.payload.legacyPlayerDecisions } : job.payload.rpgChapterAnswer;
        const prompt: ModelRequest = continuation ? { system: '', prompt: '', writingOutputMode: continuation.writingOutputMode } : this.taskPrompt(job.projectId, 'writing', {
          ...this.promptVariables(job, state), ...context.variables, context: context.text, mode: input.mode, chapterGuide: design.outline,
          ...(job.payload.writingAuthor ? { authorStyle: formatWritingAuthor(job.payload.writingAuthor as WritingAuthor) } : {}),
          maxWords: String(Math.min(20000, Math.max(100, Number(input.maxWords) || 2000))), sourceText: selected ?? '',
          writingTarget: selected ? `${input.selection ? '选定片段' : '目标章节'}：\n${selected}` : state.chapters.length ? '续写下一章' : '新故事首章',
        }, { rewriteSourceText: writingReferences(rewriteSource, []), rewriteSourceContent: rewriteSource?.text, writingReferences: design.references, writingTargetType: selected ? input.selection ? 'selection' : 'chapter' : state.chapters.length ? 'continuation' : 'opening', rpg: state.rpg, chapterAnswer: answer ? JSON.stringify(answer) : undefined });
        if (input.mode === 'rpg') {
          const previous = job.payload.rpgProvider as { id: string; protocol: string; model: string; baseUrl: string } | undefined;
          if (continuation && previous && (previous.id !== provider.id || previous.protocol !== provider.protocol || previous.model !== provider.model || previous.baseUrl !== provider.baseUrl)) throw new HttpError('RPG 续接需要使用原供应商、协议、服务地址和模型，请恢复原配置后继续');
          job.payload.rpgProvider = { id: provider.id, protocol: provider.protocol, model: provider.model, baseUrl: provider.baseUrl }; this.save(job);
        }
        const request = this.budget(job, provider, {
          ...prompt, signal: controller.signal, tools: rpg.tools, maxToolRounds: input.mode === 'rpg' ? writingSettings.maxToolRounds ?? 24 : undefined, resumeDraft, continuation,
          onTextDelta: text => this.writingDelta(jobId, text, controller.signal),
          onActivity: event => this.writingActivity(jobId, event, controller.signal, resumeDraft?.length ?? 0),
          ...(input.mode === 'rpg' ? {
            chapterBudget: { targetWords: normalizeChapterWords(input.maxWords) },
            onContinuation: (value: ModelToolContinuation) => {
              const fresh = this.live(jobId, controller.signal);
              const previous = fresh.payload.rpgContinuation as ModelToolContinuation | undefined;
              const checkpoint = JSON.parse(this.redact(JSON.stringify(value))) as ModelToolContinuation;
              fresh.payload.rpgWritingOnly = true; fresh.payload.rpgContinuation = checkpoint; this.save(fresh);
              if (checkpoint.round !== previous?.round) this.restoreRpgDraft(jobId, checkpoint, controller.signal);
            },
          } : {}),
        });
        if (recovery === 'resume' && !continuation?.pending) {
          job.payload.writingActivityScope = randomUUID(); this.save(job, false);
        }
        const { result, output } = await this.requestCaptured(jobId, 'writing', request, req => this.models.generateText(provider, req), result => result.text);
        this.applyWriting(this.live(jobId, controller.signal), output, result.text, false);
        return;
      }
      if (job.kind === 'extract') {
        job = this.live(jobId);
        if (typeof job.payload.pendingTitleChapterId === 'string') await this.nameChapter(jobId, job.payload.pendingTitleChapterId, controller.signal);
        job = this.live(jobId);
        if (typeof job.payload.pendingIllustrationChapterId === 'string') this.illustrateChapter(job, job.payload.pendingIllustrationChapterId);
        job = this.live(jobId); const pending = this.store.state(job.branchId).chapters.filter(c => c.status !== 'ready' && (!job.payload.targetChapterId || c.id === job.payload.targetChapterId));
        for (const chapter of pending) { await this.extractChapter(jobId, chapter.id, controller.signal); job = this.live(jobId); job.progress++; this.save(job); }
      }
      if (job.kind === 'import') {
        for (let index = Number(job.payload.importIndex ?? 0); index < job.total; index++) {
          job = this.live(jobId); let chapterId = job.payload.importCurrentChapterId as string | undefined;
          if (!chapterId) {
            const chapter = this.store.db.prepare('SELECT title,text FROM job_import_chapters WHERE job_id=? AND position=?').get(job.id, index) as { title: string; text: string } | undefined;
            if (!chapter) throw new HttpError('导入任务缺少原文片段，请从完整备份恢复');
            const state = this.store.state(job.branchId); const ref = this.store.putChapter(chapter.title, chapter.text, String(job.payload.sourceId ?? '')); chapterId = ref.id; state.chapters.push(ref);
            this.store.commit(job.branchId, job.baseRevisionId, state, `导入原文章节：${ref.title}`, this.checkpoint(job, { ...job.payload, importCurrentChapterId: ref.id, importIndex: index, blockIndex: 0, extractChapterId: ref.id }, index, `已保存原文 ${index + 1}/${job.total}`));
          }
          if (this.store.state(job.branchId).chapters.find(c => c.id === chapterId)?.status !== 'ready') await this.extractChapter(jobId, chapterId, controller.signal);
          job = this.live(jobId); job.progress = index + 1; job.payload = { ...job.payload, importIndex: index + 1, importCurrentChapterId: undefined, blockIndex: 0, extractChapterId: undefined }; this.save(job);
        }
      }
      job = this.live(jobId); job.status = 'completed'; job.progress = job.total; job.message = '处理完成'; this.save(job);
    } catch (error) {
      if (this.closed) return;
      if (error instanceof ModelInteractionPause) return;
      job = this.get(jobId);
      if (error instanceof ModelOutputError && !this.chargedExtractionErrors.has(error)) { if (job.payload.pendingStage === 'writing' && job.payload.mode === 'rpg' && job.payload.rpgContinuation) { this.chargeRpgUsage(jobId, error); job = this.get(jobId); } else { job.inputTokens += error.inputTokens || Number(job.payload.lastRequestInputEstimate ?? 0); job.outputTokens += error.outputTokens || Number(job.payload.lastRequestOutputLimit ?? 0); if (!error.inputTokens || !error.outputTokens) job.payload.usageEstimated = true; this.save(job); } }
      const lastOutput = job.payload.lastOutputId && job.payload.lastOutputId !== startingOutputId ? this.store.outputs.get(String(job.payload.lastOutputId)) : undefined;
      if (lastOutput && lastOutput.status !== 'applied') this.failOutput(lastOutput, error);
      if (job.status !== 'running') return;
      job.status = error instanceof HttpError && error.statusCode === 409 ? 'stale' : 'failed';
      const failureMessage = error instanceof Error ? this.redact(error.message) : '任务失败';
      job.error = lastOutput && lastOutput.status !== 'applied'
        ? lastOutput.httpStatus && lastOutput.httpStatus >= 400 ? `模型服务请求失败（HTTP ${lastOutput.httpStatus}），请求与响应已保留供作者检查`
        : lastOutput.diagnostics && lastOutput.diagnostics.transport !== 'http' ? `${failureMessage} 请求诊断已保留。`
        : lastOutput.diagnostics?.modelOutcome === 'blocked' ? '模型服务拦截了输入或输出；请查看作者请求诊断中的模型结束原因与拦截反馈'
        : lastOutput.diagnostics?.modelOutcome === 'empty' ? '模型服务返回了 HTTP 成功响应，但没有正文；请查看作者请求诊断，保留的空结果不会自动写入资料'
        : lastOutput.stage === 'architecture' ? `章节架构未完成，已保存请求与结果。${this.redact(this.issues(error)[0].message)} 请检查架构提示词或重试本轮。`
        : lastOutput.stage === 'image-placement' ? 'CG 匹配未完成，可在任务页单独重试。'
        : '模型输出已保留，请在作者模式的输出记录中查看并修正'
        : failureMessage;
      job.message = job.status === 'stale' ? '起始版本已经变化，结果未写入' : '任务失败，已保存进度，可重试'; this.save(job);
      if (job.kind === 'image-placement' && job.status === 'failed') for (const imageId of job.payload.imageIds as string[]) {
        try { this.images?.applyScenePlacement?.(imageId, String(job.payload.placementChapterId), undefined, failureMessage); } catch { /* A removed image or revised chapter is no longer writable. */ }
      }
    }
  }
}
