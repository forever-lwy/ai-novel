import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthorLibrary } from '../server/authors.js';
import { Store } from '../server/store.js';
import { StoryEngine } from '../server/engine.js';
import { buildRequestSnapshot, estimateModelRequestInputTokens } from '../server/providers.js';
import { compileTaskPrompt, defaultPromptTemplates, validatePromptTemplates } from '../shared/prompt-templates.js';
import type { AuthorBook } from '../shared/author-style.js';
import type { ModelRequest, ProviderConfig, ProviderProtocol, Settings } from '../shared/types.js';

const stores: Store[] = [], libraries: AuthorLibrary[] = [];
afterEach(async () => { for (const library of libraries.splice(0)) await library.close(); for (const store of stores.splice(0)) store.close(); });
function database(directory = mkdtempSync(join(tmpdir(), 'novel-author-'))) {
  const store = new Store(directory); stores.push(store); return store;
}
function config(): Settings {
  return { providers: [{ id: 'test', baseUrl: 'http://unused.invalid', name: '模拟', protocol: 'openai-chat' }],
    writingProviderId: 'test', writingModel: 'writer', extractionProviderId: 'test', extractionModel: 'analyst', planningProviderId: '',
    modelParameters: [{ role: 'extraction', providerId: 'test', model: 'analyst', contextTokens: 64000, maxOutputTokens: 1024 }], promptTemplates: defaultPromptTemplates() };
}
function library(store: Store, settings: Settings, respond: (request: ModelRequest, model: ProviderConfig) => unknown) {
  const value = new AuthorLibrary(store.db, () => settings, async (provider, request, validate) => ({
    value: validate(await respond(request, provider)), inputTokens: 10, outputTokens: 5,
  }));
  libraries.push(value); value.start(); return value;
}
function waitForBook(service: AuthorLibrary, id: string, bookId: string, status: AuthorBook['status']) {
  return vi.waitFor(() => expect(service.detail(id).books.find(book => book.id === bookId)?.status).toBe(status), { timeout: 6000, interval: 10 });
}
function epub() {
  return Buffer.from(zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
    'book.opf': strToU8('<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'),
    'a.xhtml': strToU8('<html><body><p>第二本的原创样本。</p></body></html>'),
  }));
}

it('serializes books, keeps originals and per-book findings, and preserves manual edits during a merge', async () => {
  const store = database(), settings = config();
  const release = Promise.withResolvers<string>();
  const calls: ModelRequest[] = [];
  const service = library(store, settings, async (req, provider) => {
    calls.push(req);
    expect(provider.model).toBe('analyst');
    if (req.prompt.includes('已有作者档案')) return { profile: await release.promise };
    return { profile: req.prompt.includes('第二本的原创样本。') ? '停顿表现迟疑' : '短句推进场面' };
  });
  const author = service.create({ name: '初名', guidance: '' });
  const first = service.upload(author.id, '雨.txt', Buffer.from('第一本的原创样本。')).books[0];
  const bytes = epub();
  const second = service.upload(author.id, '雾.epub', bytes).books[0];
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(service.detail(author.id).profile).toBe('短句推进场面');
  const merge = calls[2].prompt;
  expect(merge).toContain('短句推进场面'); expect(merge).toContain('停顿表现迟疑'); expect(merge).not.toContain('原创样本');
  service.edit(author.id, { name: '改名', guidance: '手写的视角要求', revision: author.revision });
  release.resolve('短句推进场面，停顿表现迟疑');
  await waitForBook(service, author.id, second.id, 'completed');
  const saved = service.detail(author.id);
  expect(saved).toMatchObject({ guidance: '手写的视角要求', name: '改名', profile: '短句推进场面，停顿表现迟疑' });
  expect(saved.books).toMatchObject([{ id: second.id, analysis: '停顿表现迟疑' }, { id: first.id, analysis: '短句推进场面' }]);
  expect(service.original(author.id, second.id).bytes).toEqual(bytes);
  expect(() => service.retry(author.id, first.id)).toThrow('只有中断或失败');
});

it('resumes long novels at the committed UTF-16 offset and retries a failed merge without rereading either book', async () => {
  const store = database(), settings = config();
  settings.promptTemplates!.presets.authorStyle[0].useGeneral = false;
  settings.modelParameters![0].contextTokens = 14000;
  let failFragment = true, failMerge = true;
  const fragments: string[] = []; let mergeCount = 0;
  const respond = (req: ModelRequest, provider: ProviderConfig) => {
    expect(estimateModelRequestInputTokens(provider, req) + provider.maxOutputTokens).toBeLessThanOrEqual(provider.contextTokens);
    if (req.prompt.includes('已有作者档案')) {
      mergeCount++;
      if (failMerge) { failMerge = false; throw Error('模拟合并失败'); }
      return { profile: '新旧两书的写法' };
    }
    const fragment = req.prompt.split('小说正文片段\n')[1];
    if (fragment === '旧书全文') return { profile: '上一本书的结论' };
    if (fragments.length && failFragment) { failFragment = false; throw Error('模拟片段中断'); }
    expect(fragment.isWellFormed()).toBe(true); fragments.push(fragment);
    return { profile: '本书阶段结论' };
  };
  const first = library(store, settings, respond);
  const { id } = first.create({ name: '笔名', guidance: '' });
  const old = first.upload(id, '旧书.txt', Buffer.from('旧书全文')).books[0];
  await waitForBook(first, id, old.id, 'completed');
  const source = '节'.repeat(7999) + '😀' + '短句。\n'.repeat(10000) + '尾声。';
  const book = first.upload(id, '长篇.txt', Buffer.from(source)).books[0];
  await waitForBook(first, id, book.id, 'failed');
  expect(first.detail(id).books[0].processed).toBe(fragments[0].length);
  expect(first.detail(id).profile).toBe('上一本书的结论');
  await first.close(); store.close(); stores.pop();
  const resumed = library(database(store.dataDir), settings, respond);
  expect(resumed.detail(id).books[0].status).toBe('failed');
  resumed.retry(id, book.id);
  expect(() => resumed.retry(id, book.id)).toThrow('只有中断或失败');
  await waitForBook(resumed, id, book.id, 'failed');
  expect(fragments.join('')).toBe(source);
  expect(resumed.detail(id).books[0]).toMatchObject({ processed: source.length, error: '模拟合并失败' });
  const count = fragments.length;
  resumed.retry(id, book.id);
  await waitForBook(resumed, id, book.id, 'completed');
  expect(mergeCount).toBe(2); expect(fragments).toHaveLength(count); expect(resumed.detail(id).profile).toBe('新旧两书的写法');
});

it('requires an explicit retry after a restart during a request and retains the prior profile on invalid output or insufficient context', async () => {
  const store = database(), settings = config();
  const interrupted = new AuthorLibrary(store.db, () => settings);
  const { id } = interrupted.create({ name: '笔名', guidance: '手写设定' });
  const book = interrupted.upload(id, '小说.txt', Buffer.from('一段话。')).books[0];
  store.db.prepare("UPDATE author_books SET status='running' WHERE id=?").run(book.id);
  const called = vi.fn(() => ({ profile: '   ' }));
  const service = library(store, settings, called);
  expect(service.detail(id).books[0].status).toBe('failed'); expect(called).not.toHaveBeenCalled();
  settings.modelParameters![0].contextTokens = 1024;
  service.retry(id, book.id); await waitForBook(service, id, book.id, 'failed');
  expect(called).not.toHaveBeenCalled();
  settings.extractionProviderId = ''; settings.writingModel = 'fallback-writer';
  service.retry(id, book.id); await waitForBook(service, id, book.id, 'failed');
  expect(called).toHaveBeenCalledTimes(1); expect(called.mock.calls[0][1].model).toBe('fallback-writer');
  expect(service.detail(id)).toMatchObject({ profile: '', guidance: '手写设定', books: [{ processed: 0 }] });
});

it.each<ProviderProtocol>(['openai-chat', 'openai-responses', 'gemini', 'claude'])('compiles author material once in the actual %s protocol and its preview', protocol => {
  const store = database(), settings = config(), templates = settings.promptTemplates!;
  const engine = new StoryEngine(store, () => settings);
  for (const task of ['authorStyle', 'writing'] as const) {
    const key = task === 'writing' ? 'authorStyle' : 'sourceText';
    const material = '书中有字面量 {{instruction}} 和一个独特的停顿习惯。';
    const variables = { [key]: material, instruction: '本章要求' };
    const preset = templates.presets[task][0]; templates.selected[task] = preset.id;
    preset.blocks = [{ id: 'minimal', name: '自定义', role: 'user', enabled: true, content: '简短自定任务' }];
    for (const content of ['简短自定任务', `简短自定任务 {{${key}}}`]) {
      preset.blocks[0].content = content;
      const request = compileTaskPrompt(templates, task, variables);
      expect(request.prompt.split(material)).toHaveLength(2);
      const preview = engine.previewPrompt({ task, variables, templates, runtime: {}, protocol });
      expect(preview.body).toContain(material);
      const wire = buildRequestSnapshot({ id: 'fixture', name: 'fixture', model: 'fixture', baseUrl: 'https://unused.invalid', protocol, maxOutputTokens: 1024, contextTokens: 64000 }, request);
      expect(wire.body).toContain(material);
    }
  }
});

it('upgrades old catalogs and preserves previously saved analysis presets when an older client saves', () => {
  const current = defaultPromptTemplates(), old = structuredClone(current);
  current.presets.authorStyle[0].blocks[0].content = '已保存的自定分析规则';
  Reflect.deleteProperty(old.presets, 'authorStyle'); Reflect.deleteProperty(old.selected, 'authorStyle');
  expect(validatePromptTemplates(old, current).presets.authorStyle).toEqual(current.presets.authorStyle);
  expect(validatePromptTemplates(old).selected.authorStyle).toBe('default-author-style');
  old.selected.authorStyle = 'incomplete'; expect(() => validatePromptTemplates(old, current)).toThrow('一起提供');
});
