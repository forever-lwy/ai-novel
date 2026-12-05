import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/store.js';
import { AuthorLibrary } from '../server/authors.js';
import { StoryEngine, type TextModels } from '../server/engine.js';
import { buildApp } from '../server/app.js';
import { buildWritingContext } from '../server/writing-context.js';
import { generateText, ModelOutputError } from '../server/providers.js';
import { listenLocalServer } from './local-server.mjs';
import { defaultTaskSettings } from '../shared/task-settings.js';
import type { ExtractionResult, Job, ModelRequestSnapshot, Settings, WritingEvent } from '../shared/types.js';

const stores: Store[] = []; const engines: StoryEngine[] = [];
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => { for (const ctx of apps.splice(0)) await ctx.app.close(); for (const engine of engines.splice(0)) await engine.close(); for (const store of stores.splice(0)) store.close(); });
const settings = (): Settings => ({ providers: [{ id: 'mock', name: '模拟', protocol: 'openai-chat', baseUrl: 'http://unused.invalid', model: 'writer', maxOutputTokens: 1024, contextTokens: 64000 }], writingProviderId: 'mock', planningProviderId: 'mock', extractionProviderId: 'mock', taskSettings: { ...defaultTaskSettings(), recall: { maxChapters: 0 } } });
const extraction = (): ExtractionResult => ({ summary: '旅人来到桥边。', entities: [], relations: [], foreshadows: [] });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { resolve, promise }; };
async function until<T>(read: () => T, valid: (value: T) => boolean): Promise<T> { const deadline = Date.now() + 3000; for (;;) { const value = read(); if (valid(value)) return value; if (Date.now() > deadline) throw new Error('模拟任务等待超时'); await new Promise(resolve => setTimeout(resolve, 5)); } }
const job = (engine: StoryEngine, id: string) => engine.listJobs().find(value => value.id === id)!;
const terminal = (engine: StoryEngine, id: string) => until(() => job(engine, id), value => ['completed', 'failed', 'cancelled', 'stale', 'paused'].includes(value.status));
function harness(models: TextModels, config = settings()) { const store = new Store(mkdtempSync(join(tmpdir(), 'novel-writing-flow-'))); stores.push(store); const project = store.createProject({ title: '流式测试' }); const engine = new StoryEngine(store, () => config, models); engines.push(engine); engine.start(); return { store, project, engine }; }
function mockModels(structured: () => Promise<unknown> = async () => extraction()): TextModels { return { generateText: vi.fn(async (_provider, request) => { request.onTextDelta?.('旅人'); request.onTextDelta?.('来到桥边。'); return { text: '旅人来到桥边。', inputTokens: 10, outputTokens: 12 }; }), generateStructured: vi.fn(async (_provider, _request, validate) => ({ value: validate(await structured()), inputTokens: 3, outputTokens: 4 })) }; }
function start(ctx: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) { return ctx.engine.enqueue(ctx.project.mainBranchId, 'generate', { baseRevisionId: ctx.store.getBranch(ctx.project.mainBranchId).revisionId, mode: 'original', instruction: '写下一章', title: '新章节', ...extra }); }
function readyChapter(store: Store, branchId: string, text: string) { let view = store.saveChapter(branchId, { baseRevisionId: store.getBranch(branchId).revisionId, title: '旧章节', text }); const id = view.state.chapters.at(-1)!.id; view = store.applyExtraction(branchId, view.branch.revisionId, id, { ...extraction(), summary: `${text}的完整剧情摘要。` }, true); return view; }

describe('streaming prose, detached extraction and regeneration', () => {
  it('freezes the selected author at enqueue, inherits updates on new chapters, and preserves the choice across backup, forks and opt-out', async () => {
    const models = mockModels(); const ctx = harness(models);
    const authors = new AuthorLibrary(ctx.store.db, settings);
    const author = authors.create({ name: '廊下客', guidance: '原先的叙述口吻' });
    const empty = authors.create({ name: '空档案', guidance: '' });
    expect(() => start(ctx, { authorId: empty.id })).toThrow('还没有写作设定');
    const first = start(ctx, { authorId: author.id });
    authors.edit(author.id, { name: author.name, revision: author.revision, guidance: '新的叙述口吻' });
    async function finish(id: string, branchId: string) {
      expect((await terminal(ctx.engine, id)).status).toBe('completed');
      await until(() => ctx.engine.listJobs().filter(job => job.branchId === branchId), jobs => jobs.every(job => job.status === 'completed'));
    }
    await finish(first.id, first.branchId);
    const requests = vi.mocked(models.generateText).mock.calls;
    expect(requests[0][1].prompt).toContain('原先的叙述口吻'); expect(requests[0][1].prompt).not.toContain('新的叙述口吻');
    expect(ctx.store.state(first.branchId).writingAuthor?.guidance).toBe('原先的叙述口吻');
    const inherited = start(ctx); await finish(inherited.id, inherited.branchId);
    expect(requests[1][1].prompt).toContain('新的叙述口吻');
    expect(vi.mocked(models.generateStructured).mock.calls.every(([, req]) => !req.prompt.includes('叙述口吻'))).toBe(true);
    const backup = ctx.store.exportProject(ctx.project.id);
    const restoredStore = new Store(mkdtempSync(join(tmpdir(), 'novel-restored-author-'))); stores.push(restoredStore);
    const restored = restoredStore.restoreProject(backup);
    const restoredEngine = new StoryEngine(restoredStore, settings, models); engines.push(restoredEngine); restoredEngine.start();
    const copy = restoredEngine.enqueue(restored.mainBranchId, 'generate', { baseRevisionId: restoredStore.getBranch(restored.mainBranchId).revisionId, mode: 'continuation', instruction: '续写', title: '归来' });
    expect((await terminal(restoredEngine, copy.id)).status).toBe('completed');
    expect(requests[2][1].prompt).toContain('新的叙述口吻');
    const rewrite = start(ctx, { mode: 'rewrite', chapterId: ctx.store.state(first.branchId).chapters.at(-1)!.id, authorId: null });
    await finish(rewrite.id, rewrite.branchId);
    expect(rewrite.branchId).not.toBe(first.branchId);
    expect(requests[3][1].prompt).not.toContain('叙述口吻');
    expect(ctx.store.state(rewrite.branchId).writingAuthor).toBeUndefined();
    expect(ctx.store.state(first.branchId).writingAuthor?.id).toBe(author.id);
    await until(() => restoredEngine.listJobs(), jobs => jobs.every(job => job.status === 'completed'));
    const cleared = restoredEngine.enqueue(copy.branchId, 'generate', { baseRevisionId: restoredStore.getBranch(copy.branchId).revisionId, mode: 'original', authorId: null, instruction: '换个口吻', title: '另一章' });
    expect((await terminal(restoredEngine, cleared.id)).status).toBe('completed');
    await until(() => restoredEngine.listJobs(), jobs => jobs.every(job => job.status === 'completed'));
    const earlier = restoredStore.state(copy.branchId).chapters[0];
    const regenerated = restoredEngine.enqueue(copy.branchId, 'generate', { baseRevisionId: restoredStore.getBranch(copy.branchId).revisionId, mode: 'original', regenerate: true, chapterId: earlier.id, authorId: author.id, instruction: '重写这一章', title: '修订' });
    expect((await terminal(restoredEngine, regenerated.id)).status).toBe('completed');
    expect(requests.at(-1)![1].prompt).toContain('原先的叙述口吻');
  });
  const roundSnapshot = (): ModelRequestSnapshot => ({ protocol: 'openai-chat', model: 'writer', url: 'http://unused.invalid/chat/completions', method: 'POST', headers: {}, body: '{}', startedAt: new Date().toISOString(), timeoutMs: 1000, stream: true });

  it.each([0, 1, 5])('uses configured tool rounds and %s recent complete chapters in the actual writing request', async recentChapterCount => {
    const models = mockModels(); const config = settings();
    config.taskSettings = { ...defaultTaskSettings(), recall: { maxChapters: 0 }, writing: { maxToolRounds: 31, recentChapterCount } };
    const ctx = harness(models, config);
    const chapters = [];
    for (let index = 1; index <= 6; index++) {
      const text = `${index}全文开始。${'正文材料'.repeat(500)}${index}全文结尾。`;
      const saved = ctx.store.saveChapter(ctx.project.mainBranchId, { baseRevisionId: ctx.store.getBranch(ctx.project.mainBranchId).revisionId, title: `已保存篇章${index}`, text });
      const chapter = saved.state.chapters.at(-1)!; chapters.push({ ...chapter, text });
      ctx.store.applyExtraction(ctx.project.mainBranchId, saved.branch.revisionId, chapter.id, { ...extraction(), summary: `篇章${index}的摘要。` }, true);
    }
    const writing = start(ctx); expect((await terminal(ctx.engine, writing.id)).status).toBe('completed');
    const request = vi.mocked(models.generateText).mock.calls[0][1];
    expect(request.maxToolRounds).toBe(31);
    for (const [index, chapter] of chapters.entries()) {
      if (recentChapterCount && index >= chapters.length - recentChapterCount) {
        expect(request.prompt).toContain(chapter.text); expect(request.prompt).toContain(chapter.id); expect(request.prompt).toContain(chapter.title);
      } else expect(request.prompt).not.toContain(`${index + 1}全文开始。`);
    }
    expect(request.prompt).toContain('6全文结尾。'); expect(request.prompt).toContain(chapters[5].id);
  });

  it('keeps the accumulated multi-round prose beside its immutable final provider response', async () => {
    const models = mockModels();
    models.generateText = vi.fn(async (_provider, request) => {
      request.onRequest?.(roundSnapshot()); request.onTextDelta?.('旅人停在桥边。');
      request.onResponse?.({ rawResponse: 'first tool round', text: '旅人停在桥边。', inputTokens: 10, outputTokens: 2 });
      request.onRequest?.(roundSnapshot()); request.onTextDelta?.('老吴递来一封信。');
      request.onResponse?.({ rawResponse: 'last prose round', text: '老吴递来一封信。', inputTokens: 12, outputTokens: 4 });
      return { text: '旅人停在桥边。老吴递来一封信。', inputTokens: 22, outputTokens: 6 };
    });
    const ctx = harness(models); const writing = start(ctx); expect((await terminal(ctx.engine, writing.id)).status).toBe('completed');
    const output = ctx.store.outputs.get(ctx.engine.listOutputs(writing.id)[0].id)!;
    expect(output).toMatchObject({ status: 'applied', text: '老吴递来一封信。', rawResponse: 'last prose round', normalizedText: '旅人停在桥边。老吴递来一封信。' });
    expect(ctx.store.chapter(ctx.project.mainBranchId, ctx.store.state(ctx.project.mainBranchId).chapters[0].id).text).toBe(output.normalizedText);
  });

  it('lets an author recover accumulated tool-round prose after a later failure without generating it again', async () => {
    const models = mockModels();
    models.generateText = vi.fn(async (_provider, request) => {
      request.onRequest?.(roundSnapshot()); request.onTextDelta?.('旅人停在桥边。');
      request.onResponse?.({ rawResponse: 'first tool round', text: '旅人停在桥边。', inputTokens: 10, outputTokens: 2 });
      request.onRequest?.(roundSnapshot()); request.onTextDelta?.('老吴递来');
      request.onResponse?.({ rawResponse: 'interrupted final round', text: '老吴递来', inputTokens: 12, outputTokens: 4, incomplete: true });
      throw new ModelOutputError('模拟后续工具轮中断', { inputTokens: 22, outputTokens: 6 });
    });
    const ctx = harness(models); const writing = start(ctx); expect((await terminal(ctx.engine, writing.id)).status).toBe('failed');
    const output = ctx.store.outputs.get(ctx.engine.listOutputs(writing.id)[0].id)!;
    expect(output).toMatchObject({ status: 'invalid', text: '老吴递来', rawResponse: 'interrupted final round', normalizedText: '旅人停在桥边。老吴递来' });
    ctx.engine.applyOutput(writing.id, output.id, { baseRevisionId: writing.baseRevisionId, text: `${output.normalizedText}一封信。` });
    expect(ctx.store.chapter(ctx.project.mainBranchId, ctx.store.state(ctx.project.mainBranchId).chapters[0].id).text).toBe('旅人停在桥边。老吴递来一封信。');
    const background = ctx.engine.listJobs().find(value => value.kind === 'extract')!;
    expect(background.status).toBe('paused'); ctx.engine.action(background.id, 'resume');
    expect((await terminal(ctx.engine, background.id)).status).toBe('completed'); expect(models.generateText).toHaveBeenCalledTimes(1);
  });

  it('publishes no successful completion when background-task insertion rolls the chapter transaction back', async () => {
    const ctx = harness(mockModels());
    ctx.store.db.exec("CREATE TRIGGER reject_background BEFORE INSERT ON jobs WHEN json_extract(NEW.data,'$.kind')='extract' BEGIN SELECT RAISE(ABORT,'simulated background insertion failure'); END");
    const writing = start(ctx); const events: WritingEvent[] = []; ctx.engine.subscribeWriting(writing.id, event => events.push(event));
    expect((await terminal(ctx.engine, writing.id)).status).toBe('failed');
    expect(ctx.store.state(ctx.project.mainBranchId).chapters).toHaveLength(0);
    expect(events.some(event => event.type === 'status' && event.job.status === 'completed')).toBe(false);
    expect(ctx.engine.listJobs().filter(value => value.kind === 'extract')).toHaveLength(0);
  });

  it('preserves the rejected chapter plan together with the current later plans on a regeneration branch', async () => {
    const models = mockModels(); const ctx = harness(models);
    const branch = ctx.store.getBranch(ctx.project.mainBranchId);
    ctx.store.updateOutline(branch.id, branch.revisionId, { worldview: '古城世界观', locked: '', fine: [{ chapter: 1, title: '桥边', goal: '发现必须保留的目标章暗号' }, { chapter: 2, title: '追踪', goal: '追踪暗号来源' }] });
    const original = readyChapter(ctx.store, branch.id, '旅人看到旧桥。');
    ctx.store.updateOutline(branch.id, original.branch.revisionId, { worldview: '古城世界观', locked: '', fine: [{ chapter: 2, title: '新追踪安排', goal: '作者修改后的后续规划' }] });
    const writing = start(ctx, { chapterId: original.state.chapters[0].id, regenerate: true });
    expect((await terminal(ctx.engine, writing.id)).status).toBe('completed');
    const request = vi.mocked(models.generateText).mock.calls[0][1];
    expect(request.prompt).not.toContain('发现必须保留的目标章暗号');
    expect(ctx.store.state(writing.branchId).outline.fine).toContainEqual({ chapter: 2, title: '新追踪安排', goal: '作者修改后的后续规划' });
    expect(ctx.store.state(branch.id).chapters[0].id).toBe(original.state.chapters[0].id);
  });

  it('streams deltas before completion and persists prose while extraction is still running', async () => {
    const delayed = deferred<unknown>(); const models = mockModels(() => delayed.promise); const ctx = harness(models); const writing = start(ctx);
    const events: WritingEvent[] = []; const unsubscribe = ctx.engine.subscribeWriting(writing.id, event => events.push(event));
    expect((await terminal(ctx.engine, writing.id)).status).toBe('completed');
    const background = await until(() => ctx.engine.listJobs().find(value => value.kind === 'extract'), value => value?.status === 'running');
    expect(events.filter(event => event.type === 'delta')).toEqual([{ type: 'delta', text: '旅人' }, { type: 'delta', text: '来到桥边。' }]);
    expect(ctx.store.state(ctx.project.mainBranchId).chapters[0]).toMatchObject({ status: 'pending', summary: '' });
    expect(ctx.engine.writingSnapshot(writing.id)).toMatchObject({ text: '旅人来到桥边。', chapterId: ctx.store.state(ctx.project.mainBranchId).chapters[0].id });
    expect(models.generateStructured).toHaveBeenCalledTimes(1); // No automatic planning request.
    delayed.resolve(extraction()); expect((await terminal(ctx.engine, background!.id)).status).toBe('completed'); unsubscribe();
  });

  it('offers an unfinished-background choice and rejects late extraction after branching', async () => {
    const delayed = deferred<unknown>(); let calls = 0; const models = mockModels(async () => ++calls === 1 ? delayed.promise : extraction()); const ctx = harness(models);
    const writing = start(ctx); await terminal(ctx.engine, writing.id);
    const background = await until(() => ctx.engine.listJobs().find(value => value.kind === 'extract'), value => value?.status === 'running');
    const original = ctx.store.view(ctx.project.mainBranchId, true); const chapterId = original.state.chapters[0].id;
    expect(() => start(ctx, { chapterId, regenerate: true })).toThrow('后台资料整理尚未完成');
    expect(ctx.store.listBranches(ctx.project.id)).toHaveLength(1);
    const alternate = start(ctx, { chapterId, regenerate: true, discardBackground: true });
    expect(alternate.branchId).not.toBe(ctx.project.mainBranchId); expect(job(ctx.engine, background!.id).status).toBe('cancelled');
    delayed.resolve({ ...extraction(), summary: '被放弃的旧资料结果。' }); await terminal(ctx.engine, alternate.id);
    const newBackground = await until(() => ctx.engine.listJobs().find(value => value.kind === 'extract' && value.branchId === alternate.branchId), Boolean);
    await terminal(ctx.engine, newBackground!.id);
    expect(ctx.store.getBranch(ctx.project.mainBranchId).revisionId).toBe(original.branch.revisionId);
    expect(ctx.store.state(ctx.project.mainBranchId).chapters[0]).toMatchObject({ id: chapterId, summary: '', status: 'pending' });
    expect(ctx.store.state(alternate.branchId).chapters[0].summary).not.toContain('被放弃');
    expect(ctx.store.exportText(ctx.project.mainBranchId)).toBe(ctx.store.exportText(alternate.branchId));
  });

  it('regenerates a completed historical chapter from its earlier canon and preserves both originals', async () => {
    const ctx = harness(mockModels()); const first = readyChapter(ctx.store, ctx.project.mainBranchId, '第一章内容。'); readyChapter(ctx.store, ctx.project.mainBranchId, '第二章内容。');
    const alternate = start(ctx, { chapterId: first.state.chapters[0].id, regenerate: true }); await terminal(ctx.engine, alternate.id);
    const branch = ctx.store.getBranch(alternate.branchId); expect(branch.parentBranchId).toBe(ctx.project.mainBranchId);
    expect(ctx.store.state(alternate.branchId).chapters).toHaveLength(1); expect(ctx.store.state(ctx.project.mainBranchId).chapters).toHaveLength(2);
    const request = vi.mocked((ctx.engine as unknown as { models: TextModels }).models.generateText).mock.calls[0][1];
    expect(request.prompt).not.toContain('第二章内容'); expect(request.prompt).not.toContain('第一章内容');
  });

  it('generates three alternative sixteenth chapters as siblings without modifying their shared fifteen chapters', async () => {
    const models = mockModels(); const ctx = harness(models);
    for (let index = 1; index <= 15; index++) readyChapter(ctx.store, ctx.project.mainBranchId, `第${index}章既有正文。`);
    const prefix = ctx.store.state(ctx.project.mainBranchId).chapters;
    const first = start(ctx); expect((await terminal(ctx.engine, first.id)).status).toBe('completed');
    const firstState = ctx.store.state(first.branchId);
    const second = start(ctx, { chapterId: firstState.chapters[15].id, regenerate: true, branchName: '第十六章第二版' });
    expect((await terminal(ctx.engine, second.id)).status).toBe('completed');
    const secondState = ctx.store.state(second.branchId);
    const third = ctx.engine.enqueue(second.branchId, 'generate', { baseRevisionId: ctx.store.getBranch(second.branchId).revisionId, mode: 'original', instruction: '再次重新生成', title: '新章节', chapterId: secondState.chapters[15].id, regenerate: true, branchName: '第十六章第三版' });
    expect((await terminal(ctx.engine, third.id)).status).toBe('completed');
    expect(ctx.store.getBranch(second.branchId).parentBranchId).toBe(ctx.project.mainBranchId);
    expect(ctx.store.getBranch(third.branchId).parentBranchId).toBe(ctx.project.mainBranchId);
    const states = [first, second, third].map(job => ctx.store.state(job.branchId));
    expect(states.every(state => state.chapters.length === 16 && state.chapters.slice(0, 15).every((chapter, index) => chapter.id === prefix[index].id))).toBe(true);
    expect(new Set(states.map(state => state.chapters[15].id)).size).toBe(3);
    expect(ctx.store.state(first.branchId)).toEqual(firstState); expect(ctx.store.state(second.branchId)).toEqual(secondState);
    expect(models.generateText).toHaveBeenCalledTimes(3);
  });

  it('publishes the complete rewritten chapter and shifts fragment activity without post-planning', async () => {
    const prefix = '原文开头🙂\n'; const old = '旧片段'; const suffix = '\n原文结尾。'; const replacement = '新的片段。'; const expected = prefix + replacement + suffix;
    const events: WritingEvent[] = []; let writingId = ''; const config = settings(); config.taskSettings = { extraction: { autoRetry: false, maxRetries: 0, retryDelayMs: 0 }, planning: { enabled: true, mode: 'tool' } };
    const models = mockModels(); let ctx!: ReturnType<typeof harness>;
    models.generateText = vi.fn(async (_provider, request) => {
      if (request.tools?.some(tool => tool.name === 'update_plot_plan')) {
        const snapshots = events.filter((event): event is Extract<WritingEvent, { type: 'snapshot' }> => event.type === 'snapshot'); expect(snapshots.at(-1)?.text).toBe(expected);
        expect(ctx.engine.writingSnapshot(writingId).text).toBe(expected); expect(ctx.engine.listWritingActivities(writingId).find(activity => activity.id === 'rewrite-thought')?.proseOffset).toBe(prefix.length);
        request.onActivity?.({ type: 'thinking', id: 'post-thought', text: '根据完成正文安排后续。' }); expect(ctx.engine.listWritingActivities(writingId).find(activity => activity.id.includes('post-thought'))?.proseOffset).toBe(expected.length);
        throw new Error('规划暂时失败');
      }
      request.onActivity?.({ type: 'thinking', id: 'rewrite-thought', text: '只替换指定片段。' }); request.onActivity?.({ type: 'thinking_done', id: 'rewrite-thought' }); request.onTextDelta?.(replacement); return { text: replacement, inputTokens: 10, outputTokens: 5 };
    });
    ctx = harness(models, config); const saved = readyChapter(ctx.store, ctx.project.mainBranchId, prefix + old + suffix);
    const writing = start(ctx, { mode: 'rewrite', chapterId: saved.state.chapters[0].id, selection: { start: prefix.length, end: prefix.length + old.length } }); writingId = writing.id; ctx.engine.subscribeWriting(writing.id, event => events.push(event));
    expect((await terminal(ctx.engine, writing.id)).status).toBe('completed'); expect(ctx.engine.writingSnapshot(writing.id).text).toBe(expected); expect(ctx.store.chapter(writing.branchId, ctx.engine.listJobs().find(job => job.id === writing.id)!.generatedChapterId!).text).toBe(expected);
    expect(models.generateText).toHaveBeenCalledTimes(1); expect(ctx.engine.listWritingActivities(writing.id).find(activity=>activity.id==='rewrite-thought')?.proseOffset).toBe(prefix.length);
  });

  it('restores historical AI role classification while carrying explicit author choices into regeneration', async () => {
    const ctx = harness(mockModels()); const first = readyChapter(ctx.store, ctx.project.mainBranchId, '第一章。');
    first.state.entities.push({ id: 'role', kind: 'character', name: '林舟', aliases: [], description: '旅人', visibility: 'public', locked: false, facts: [], isMain: false, isMainSource: 'extraction' });
    ctx.store.commit(ctx.project.mainBranchId, first.branch.revisionId, first.state, '早期配角');
    const current = readyChapter(ctx.store, ctx.project.mainBranchId, '第二章。'); current.state.entities[0].isMain = true;
    ctx.store.commit(ctx.project.mainBranchId, current.branch.revisionId, current.state, '后来AI识别主角');
    const target = current.state.chapters[1].id; const historical = start(ctx, { chapterId: target, regenerate: true });
    expect(ctx.store.state(historical.branchId).entities[0]).toMatchObject({ isMain: false, isMainSource: 'extraction' });
    ctx.store.updateEntity(ctx.project.mainBranchId, ctx.store.getBranch(ctx.project.mainBranchId).revisionId, { ...current.state.entities[0], isMain: true });
    const authored = start(ctx, { chapterId: target, regenerate: true });
    expect(ctx.store.state(authored.branchId).entities[0]).toMatchObject({ isMain: true, isMainSource: 'author' });
    await terminal(ctx.engine, historical.id); await terminal(ctx.engine, authored.id);
  });

  it('keeps streaming drafts through restart and backup without issuing another writing request', async () => {
    const started = deferred<void>(); const models = mockModels();
    models.generateText = vi.fn(async (_provider, request) => { request.onTextDelta?.('尚未完成的正文'); started.resolve(); await new Promise((_, reject) => request.signal!.addEventListener('abort', () => reject(new Error('停止')), { once: true })); throw new Error('停止'); });
    const ctx = harness(models); const writing = start(ctx); await started.promise; await ctx.engine.close();
    const replacement = new StoryEngine(ctx.store, settings, models); engines.push(replacement); replacement.start();
    expect(replacement.writingSnapshot(writing.id)).toMatchObject({ text: '尚未完成的正文', job: { status: 'paused' } });
    const restored = ctx.store.restoreProject(ctx.store.exportProject(ctx.project.id));
    const recovered = replacement.listJobs(restored.id).find(value => value.kind === 'generate')!;
    expect(replacement.writingSnapshot(recovered.id)).toMatchObject({ text: '尚未完成的正文', job: { status: 'paused' } });
    expect(models.generateText).toHaveBeenCalledTimes(1);
    vi.mocked(models.generateText).mockImplementationOnce(async (_provider, request) => {
      expect(request.resumeDraft).toBe('尚未完成的正文');
      request.onTextDelta?.('终于写完。');
      return { text: request.resumeDraft + '终于写完。', inputTokens: 10, outputTokens: 3 };
    });
    replacement.action(recovered.id, 'resume');
    expect((await terminal(replacement, recovered.id)).status).toBe('completed');
    expect(replacement.writingSnapshot(recovered.id).text).toBe('尚未完成的正文终于写完。');
    expect(replacement.writingSnapshot(writing.id)).toMatchObject({ text: '尚未完成的正文', job: { status: 'paused', canResumeDraft: true } });
    ctx.store.saveChapter(writing.branchId, { baseRevisionId: writing.baseRevisionId, title: '另一版本', text: '作者已另写正文。' });
    expect(() => replacement.action(writing.id, 'resume')).toThrow();
    expect(replacement.writingSnapshot(writing.id).text).toBe('尚未完成的正文');
    expect(models.generateText).toHaveBeenCalledTimes(2);
  });

  it.each(['gemini', 'openai-chat', 'openai-responses', 'claude', 'legacy', 'activity-only backup', 'model change', 'budget', 'partial prose', 'retry'] as const)('recovers writing interrupted after tool calls (%s)', async scenario => {
    const protocol = ['openai-chat', 'openai-responses', 'claude'].includes(scenario) ? scenario as 'openai-chat' | 'openai-responses' | 'claude' : 'gemini';
    const bodies: any[] = [];
    let sourceChapterId = '';
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const index = bodies.length; bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      const partial = scenario === 'partial prose';
      if (index === 2 && !partial || index === 3 && scenario === 'gemini') { res.writeHead(520); res.end('gateway error'); return; }
      const call = index === 0 ? { name: 'list_text_files', args: {} }
        : index === 1 ? { name: 'search_text', args: { keywords: ['铜铃'] } }
        : index === 3 && scenario === 'activity-only backup' ? { name: 'read_chapter', args: { chapterId: sourceChapterId } } : undefined;
      const id = 'lookup-' + index; const text = '桥下的铜铃又响了一声。';
      if (protocol !== 'gemini') {
        const usage = { input_tokens: 10, output_tokens: 3 };
        const response = protocol === 'claude' ? { content: call ? [{ type: 'thinking', thinking: '核对', signature: 'signed' }, { type: 'tool_use', id, name: call.name, input: call.args }] : [{ type: 'text', text }], stop_reason: call ? 'tool_use' : 'end_turn', usage }
          : protocol === 'openai-responses' ? { status: 'completed', output: call ? [{ type: 'reasoning', encrypted_content: 'signed' }, { type: 'function_call', call_id: id, name: call.name, arguments: JSON.stringify(call.args) }] : [{ type: 'message', content: [{ type: 'output_text', text }] }], usage }
          : { choices: [{ message: call ? { reasoning_content: '核对', tool_calls: [{ type: 'function', id, function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: text }, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } };
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response)); return;
      }
      const parts = call ? [...(partial && !index ? [{ text: '桥头。' }] : []), { functionCall: { id, ...call }, thoughtSignature: 'signed-' + index }] : [{ text: partial && index === 2 ? '风停了，' : text }];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: partial && index === 2 ? 'MAX_TOKENS' : 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 1 } })}\n\n`);
    });
    await listenLocalServer(upstream);
    try {
      const config = settings(); config.providers[0].protocol = protocol; config.providers[0].baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const models = mockModels(); models.generateText = generateText;
      const ctx = harness(models, config); sourceChapterId = readyChapter(ctx.store, ctx.project.mainBranchId, '旧桥悬着铜铃。').state.chapters[0].id;
      let writing = start(ctx, { mode: 'continuation' });
      const partial = scenario === 'partial prose';
      expect(await terminal(ctx.engine, writing.id)).toMatchObject({ status: 'failed', error: partial ? expect.any(String) : expect.stringContaining('520'), canResumeTools: true, inputTokens: partial ? 30 : 20, outputTokens: partial ? 9 : 6 });
      expect(ctx.engine.writingSnapshot(writing.id).text).toBe(partial ? '桥头。风停了，' : '');
      const tools = ctx.engine.listWritingActivities(writing.id).filter(activity => activity.kind === 'tool');
      expect(tools.map(tool => tool.name)).toEqual(['list_text_files', 'search_text']);
      expect(JSON.stringify(tools[1].result)).toContain('旧桥悬着铜铃。');
      expect(bodies).toHaveLength(3);
      const id = ctx.engine.listOutputs(writing.id)[0].id;
      if (scenario === 'legacy') ctx.store.db.prepare("UPDATE model_outputs SET data=json_remove(data,'$.request.writingTurn') WHERE id=?").run(id);
      if (scenario === 'activity-only backup') {
        ctx.store.db.prepare("UPDATE model_outputs SET data=json_remove(data,'$.request') WHERE id=?").run(id);
        const restored = ctx.store.restoreProject(ctx.store.exportProject(ctx.project.id)); writing = ctx.engine.listJobs(restored.id).find(job => job.kind === 'generate')!;
      }
      await ctx.engine.close();
      const engine = new StoryEngine(ctx.store, () => config, models); engines.push(engine); engine.start();
      expect(bodies).toHaveLength(3); expect(engine.writingSnapshot(writing.id).job.canResumeTools).toBe(true);
      if (scenario === 'model change') config.writingModel = 'another-writer';
      if (scenario === 'budget') {
        config.providers[0].contextTokens = 100; engine.action(writing.id, 'resume');
        expect(await terminal(engine, writing.id)).toMatchObject({ status: 'failed', canResumeTools: true, error: expect.stringContaining('上下文') });
        expect(bodies).toHaveLength(3); config.providers[0].contextTokens = 64000;
      }
      engine.action(writing.id, scenario === 'retry' ? 'retry' : 'resume');
      expect(() => engine.action(writing.id, 'resume')).toThrow();
      if (scenario === 'gemini') {
        expect(await terminal(engine, writing.id)).toMatchObject({ status: 'failed', canResumeTools: true });
        engine.action(writing.id, 'resume');
      }
      const backup = scenario === 'activity-only backup';
      expect(await terminal(engine, writing.id)).toMatchObject({ status: 'completed', inputTokens: backup || partial ? 40 : 30, outputTokens: backup || partial ? 12 : 9 });
      expect(bodies).toHaveLength(scenario === 'gemini' || backup ? 5 : 4);
      const finalTools = engine.listWritingActivities(writing.id).filter(activity => activity.kind === 'tool');
      if (scenario === 'retry') { expect(bodies[3]).toEqual(bodies[0]); expect(finalTools).toEqual([]); }
      else {
        expect(backup ? finalTools.slice(0, 2) : finalTools).toEqual(tools);
        if (backup) {
          expect(finalTools[2]).toMatchObject({ name: 'read_chapter', status: 'completed' });
          expect(JSON.stringify(finalTools[2].result)).toContain('旧桥悬着铜铃。');
        }
        if (backup || scenario === 'model change') {
          const material = bodies[3].contents.flatMap((message: any) => message.parts.map((part: any) => part.text)).find((text: string | undefined) => text?.includes('本章在使用工具之后中断'));
          expect(material).toContain(JSON.stringify(tools[1].result));
          expect(material).toContain('list_text_files'); expect(material).toContain('search_text');
        } else if (partial) {
          const parts = bodies[3].contents.at(-1).parts;
          expect(parts.slice(0, -1)).toEqual(bodies[2].contents.at(-1).parts);
          expect(parts.at(-1).text).toContain('已写到这里：\n风停了，');
        } else {
          expect(bodies[3]).toEqual(bodies[2]);
          if (scenario === 'gemini') expect(bodies[4]).toEqual(bodies[2]);
        }
      }
      expect(engine.writingSnapshot(writing.id).text).toBe((partial ? '桥头。风停了，' : '') + '桥下的铜铃又响了一声。');
    } finally {
      upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('continues a selected rewrite across two interruptions and saves its combined prose and activity positions once', async () => {
    const portions = ['小船🛶上，风吹', '过水面。\n\n', '岸上传来脚步声。'];
    const prompts: string[] = [];
    const upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const attempt = prompts.length; prompts.push(body.messages.map((message: { content: string }) => message.content).join('\n'));
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const frame = (delta: Record<string, string>, finish_reason: string | null = null) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`);
      frame({ reasoning_content: '检查人物位置。' }); frame({ content: portions[attempt] }); frame({}, attempt === 2 ? 'stop' : 'length');
      response.end('data: [DONE]\n\n');
    });
    await listenLocalServer(upstream);
    try {
      const config = settings(); config.providers[0].baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
      const models = mockModels(); models.generateText = generateText;
      const ctx = harness(models, config);
      const before = '序🌉。', replaced = '旧段落。', after = '收尾。';
      const original = readyChapter(ctx.store, ctx.project.mainBranchId, before + replaced + after).state.chapters[0];
      const writing = start(ctx, { mode: 'rewrite', chapterId: original.id, selection: { start: before.length, end: before.length + replaced.length } });
      const snapshot = () => ctx.engine.writingSnapshot(writing.id);
      expect(await terminal(ctx.engine, writing.id)).toMatchObject({ status: 'failed', canResumeDraft: true });
      expect(snapshot().text).toBe(portions[0]);
      config.providers[0].contextTokens = 100;
      ctx.engine.action(writing.id, 'resume');
      expect(await terminal(ctx.engine, writing.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('上下文') });
      expect(prompts).toHaveLength(1); expect(snapshot().text).toBe(portions[0]);
      config.providers[0].contextTokens = 64000;
      ctx.engine.action(writing.id, 'resume');
      expect(() => ctx.engine.action(writing.id, 'resume')).toThrow();
      expect(await terminal(ctx.engine, writing.id)).toMatchObject({ status: 'failed', canResumeDraft: true });
      expect(snapshot().text).toBe(portions[0] + portions[1]);
      ctx.engine.action(writing.id, 'resume');
      expect(await terminal(ctx.engine, writing.id)).toMatchObject({ status: 'completed', inputTokens: 30, outputTokens: 12 });
      expect(prompts).toHaveLength(3); expect(prompts[1]).toContain(portions[0]); expect(prompts[2]).toContain(portions[0] + portions[1]);
      expect(prompts[2]).toContain(before + replaced + after);
      const final = before + portions.join('') + after;
      expect(snapshot().text).toBe(final); expect(ctx.store.chapter(writing.branchId, snapshot().chapterId!).text).toBe(final);
      expect(ctx.store.chapter(ctx.project.mainBranchId, original.id).text).toBe(before + replaced + after);
      expect(ctx.engine.listWritingActivities(writing.id).map(activity => activity.proseOffset)).toEqual([before.length, before.length + portions[0].length, before.length + portions[0].length + portions[1].length]);
      expect(ctx.engine.listJobs().filter(job => job.kind === 'extract' && job.branchId === writing.branchId)).toHaveLength(1);
    } finally {
      upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('fails a full mandatory context before requesting a model instead of silently dropping recent prose', async () => {
    const config = settings(); config.providers[0].contextTokens = 4000; const models = mockModels(); const ctx = harness(models, config);
    readyChapter(ctx.store, ctx.project.mainBranchId, '长正文'.repeat(1800)); const writing = start(ctx);
    const result = await terminal(ctx.engine, writing.id); expect(result.status).toBe('failed'); expect(result.error).toContain('上下文');
    expect(models.generateText).not.toHaveBeenCalled(); expect(ctx.store.state(ctx.project.mainBranchId).chapters).toHaveLength(1);
  });
});

describe('author-confirmed plot summary compression', () => {
  it('only uses a compression after explicit confirmation and invalidates stale proposals', async () => {
    const models = mockModels(async () => ({ text: '旅人抵达。' })); const ctx = harness(models); const before = readyChapter(ctx.store, ctx.project.mainBranchId, '旅人来到旧桥并发现关键线索。'.repeat(8));
    const compression = ctx.engine.enqueue(ctx.project.mainBranchId, 'plan', { baseRevisionId: before.branch.revisionId, purpose: 'compress-summary' }); await terminal(ctx.engine, compression.id);
    expect(ctx.store.getBranch(ctx.project.mainBranchId).revisionId).toBe(before.branch.revisionId); expect(ctx.store.state(ctx.project.mainBranchId).outline.summaryCompression).toBeUndefined();
    const proposal = ctx.engine.summaryCompression(compression.id); const confirmed = ctx.engine.confirmSummaryCompression(ctx.project.mainBranchId, { baseRevisionId: proposal.baseRevisionId, jobId: compression.id, text: proposal.text });
    expect(confirmed.state.outline.summaryCompression).toEqual({ text: proposal.text, chapterIds: proposal.chapterIds });
    const context = buildWritingContext({ state: confirmed.state, chapterText: id => ctx.store.chapter(ctx.project.mainBranchId, id).text }).text;
    expect(context).toContain('authorConfirmedSummary');
    const restored = ctx.store.restoreProject(ctx.store.exportProject(ctx.project.id)); const recovered = ctx.store.state(restored.mainBranchId);
    expect(recovered.outline.summaryCompression).toEqual({ text: proposal.text, chapterIds: recovered.chapters.map(chapter => chapter.id) });
    expect(recovered.chapters[0].id).not.toBe(proposal.chapterIds[0]);
    const corrupted = structuredClone(ctx.store.exportProject(ctx.project.id));
    const { gunzipSync, gzipSync } = await import('node:zlib'); const entry = corrupted.revisions.find(revision => revision.revision.id === confirmed.branch.revisionId)!; const state = JSON.parse(gunzipSync(Buffer.from(entry.snapshot, 'base64')).toString());
    state.outline.summaryCompression.chapterIds = ['missing-chapter']; entry.snapshot = gzipSync(JSON.stringify(state)).toString('base64');
    expect(() => ctx.store.restoreProject(corrupted)).toThrow('压缩摘要存在无效章节关联');
    expect(() => ctx.engine.confirmSummaryCompression(ctx.project.mainBranchId, { baseRevisionId: confirmed.branch.revisionId, jobId: compression.id, text: proposal.text })).toThrow('版本已变化');
  });

  it('requires authentication for streams and returns full job metadata in every view', async () => {
    const ctx = await buildApp({ initialPassword: 'flow-test-password', dataDir: mkdtempSync(join(tmpdir(), 'novel-stream-api-')), startEngine: false }); apps.push(ctx);
    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'flow-test-password' } }); const cookies = { session: login.cookies.find(cookie => cookie.name === 'session')!.value };
    const project = ctx.store.createProject({ title: '流权限' }); const writing = ctx.engine.enqueue(project.mainBranchId, 'generate', { baseRevisionId: ctx.store.getBranch(project.mainBranchId).revisionId, mode: 'original', instruction: 'SECRET_AUTHOR_INSTRUCTION', title: 'SECRET_FUTURE_TITLE' }); ctx.engine.action(writing.id, 'pause');
    const readerJobs = await ctx.app.inject({ url: '/api/jobs', cookies }); const authorJobs = await ctx.app.inject({ url: '/api/jobs?view=author', cookies });
    expect(readerJobs.body).toContain('SECRET_AUTHOR_INSTRUCTION'); expect(authorJobs.body).toContain('SECRET_AUTHOR_INSTRUCTION');
    expect(readerJobs.body).toContain('SECRET_FUTURE_TITLE'); expect(authorJobs.body).toContain('SECRET_FUTURE_TITLE');
    expect((await ctx.app.inject(`/api/jobs/${writing.id}/events?view=author`)).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: `/api/jobs/${writing.id}/events`, cookies })).statusCode).toBe(200);
    expect((await ctx.app.inject({ url: `/api/jobs/${writing.id}/summary-compression`, cookies })).statusCode).toBe(409);
    const stream = await ctx.app.inject({ url: `/api/jobs/${writing.id}/events?view=author`, cookies }); expect(stream.statusCode).toBe(200); expect(stream.body).toContain('"type":"snapshot"'); expect(stream.body).toContain('"status":"paused"');
  });
});
