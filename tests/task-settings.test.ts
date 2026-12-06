import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../server/app.js';
import { SettingsStore } from '../server/security.js';
import { defaultTaskSettings, normalizeTaskSettings, parseTaskSettings } from '../shared/task-settings.js';
import { defaultImageSettings } from '../shared/image-settings.js';
import { defaultPromptTemplates } from '../shared/prompt-templates.js';

const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => { for (const ctx of apps.splice(0)) await ctx.app.close(); });
const base = { providers: [], writingProviderId: '', planningProviderId: '', extractionProviderId: '' };
async function context() {
  const ctx = await buildApp({ initialPassword: 'task-settings-fixture', dataDir: mkdtempSync(join(tmpdir(), 'novel-task-settings-')), startEngine: false }); apps.push(ctx);
  const loginResponse = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'task-settings-fixture' } });
  return { ...ctx, cookies: { session: loginResponse.cookies.find(cookie => cookie.name === 'session')!.value } };
}

describe('task settings compatibility and validation', () => {
  it('defaults old and new installations without rewriting stored settings on read', async () => {
    const ctx = await context();
    expect((await ctx.app.inject({ url: '/api/settings', cookies: ctx.cookies })).json().taskSettings).toEqual(defaultTaskSettings());
    expect(ctx.settings.meta('settings')).toBeUndefined();
    const old = JSON.stringify({ ...base, imageSettings: { ...defaultImageSettings(), stylePrompt: '保留原画风' } });
    ctx.settings.setMeta('settings', old);
    const read = (await ctx.app.inject({ url: '/api/settings', cookies: ctx.cookies })).json();
    expect(read.taskSettings).toEqual(defaultTaskSettings());
    expect(read.imageSettings.stylePrompt).toBe('保留原画风');
    expect(ctx.settings.meta('settings')).toBe(old);
    expect((await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: base })).statusCode).toBe(200);
    expect(ctx.settings.get().taskSettings).toEqual(defaultTaskSettings());
  });

  it('opens a pre-architecture configuration with its selected model, parameters, limits and archived author presets', async () => {
    const ctx = await context();
    const templates = defaultPromptTemplates();
    const { architecture: oldPreset, ...presets } = templates.presets;
    const { architecture: oldSelection, ...selected } = templates.selected;
    const legacyPreset = { id: 'my-recall', name: '作者的旧选章规则', blocks: [{ id: 'rules', name: '规则', role: 'user', enabled: true, content: '作者编辑过的目录 {{recallCandidates}}' }] };
    ctx.settings.setMeta('settings', JSON.stringify({ ...base, providers: [{ id: 'old', name: '旧连接', protocol: 'openai-chat', baseUrl: 'https://example.invalid' }],
      recallProviderId: 'old', recallModel: 'archive-reader', modelParameters: [{ role: 'recall', providerId: 'old', model: 'archive-reader', contextTokens: 64000, maxOutputTokens: 4096, temperature: 0 }],
      taskSettings: { writing: { recentChapterCount: 2, maxToolRounds: 17 }, recall: { maxChapters: 3 }, extraction: defaultTaskSettings().extraction },
      promptTemplates: { ...templates, presets: { ...presets, recall: [legacyPreset] }, selected: { ...selected, recall: legacyPreset.id } } }));
    const migrated = ctx.settings.get();
    expect(migrated).toMatchObject({ architectureProviderId: 'old', architectureModel: 'archive-reader', taskSettings: { architecture: { maxToolRounds: 17, maxChapters: 3 } } });
    expect(migrated.modelParameters).toContainEqual(expect.objectContaining({ role: 'architecture', model: 'archive-reader', temperature: 0 }));
    expect(migrated.promptTemplates!.selected.architecture).toBe('default-architecture');
    expect(migrated.promptTemplates!.presets.recall).toEqual([legacyPreset]);
    ctx.settings.save(migrated); expect(ctx.settings.get()).toEqual(migrated);
  });

  it('fills absent nested fields during stored-config migration and saves a complete value', async () => {
    const ctx = await context();
    const partial = { extraction: { autoRetry: true }, planning: { enabled: false } };
    const expected = { ...defaultTaskSettings(), extraction: { outputMode: 'prompt', autoRetry: true, maxRetries: 2, retryDelayMs: 5000 } };
    expect(normalizeTaskSettings(partial)).toEqual(expected);
    const raw = JSON.stringify({ ...base, taskSettings: partial }); ctx.settings.setMeta('settings', raw);
    expect(ctx.settings.get().taskSettings).toEqual(expected);
    expect(ctx.settings.meta('settings')).toBe(raw);
    ctx.settings.save(ctx.settings.get());
    expect(JSON.parse(ctx.settings.meta('settings')!).taskSettings).toEqual(expected);
  });

  it('roundtrips configured settings and preserves them with other settings when an older client omits them', async () => {
    const ctx = await context();
    const taskSettings = { writing: { recentChapterCount: 8 }, architecture: { maxToolRounds: 40, maxChapters: 7 }, extraction: { outputMode: 'tool', autoRetry: true, maxRetries: 4, retryDelayMs: 1200 } };
    const promptTemplates = defaultPromptTemplates(); promptTemplates.presets.writing[0].blocks[0].content = '保留作者提示词';
    const imageSettings = { ...defaultImageSettings(), stylePrompt: '保留作者画风' };
    const input = { ...base, providers: [{ id: 'text', name: '测试连接', protocol: 'openai-chat', baseUrl: 'https://fixture.invalid/v1', apiKey: 'task-fixture-secret' }], promptTemplates, imageSettings, taskSettings };
    const saved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: input });
    expect(saved.statusCode).toBe(200); expect(saved.json().taskSettings).toEqual(taskSettings);
    expect(new SettingsStore(ctx.store.db, ctx.dataDir).get().taskSettings).toEqual(taskSettings);
    const { taskSettings: _omitted, ...legacy } = saved.json();
    const updated = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: legacy });
    expect(updated.statusCode).toBe(200); expect(updated.json().taskSettings).toEqual(taskSettings);
    expect(ctx.settings.get().promptTemplates).toEqual(promptTemplates);
    expect(ctx.settings.get().imageSettings).toEqual(imageSettings);
    expect(ctx.settings.get().providers[0].apiKey).toBe('task-fixture-secret');
    expect(ctx.settings.meta('settings')).not.toContain('task-fixture-secret');
    // Older clients may still send retry settings without knowing the output mode.
    const oldClient = saved.json(); delete oldClient.taskSettings.extraction.outputMode; delete oldClient.taskSettings.writing; delete oldClient.taskSettings.architecture;
    const preserved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: oldClient });
    expect(preserved.statusCode).toBe(200); expect(preserved.json().taskSettings).toEqual(taskSettings);
    for (const outputMode of ['structured', 'prompt', 'tool']) {
      const next = { ...saved.json(), taskSettings: { ...taskSettings, extraction: { ...taskSettings.extraction, outputMode } } };
      const result = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: next });
      expect(result.statusCode).toBe(200); expect(new SettingsStore(ctx.store.db, ctx.dataDir).get().taskSettings!.extraction.outputMode).toBe(outputMode);
    }
  });

  it('strictly rejects malformed settings before changing storage and accepts numeric boundaries', async () => {
    const ctx = await context();
    const taskSettings = defaultTaskSettings();
    ctx.settings.save({ ...base, taskSettings }); const before = ctx.settings.meta('settings');
    const invalid = [
      null, {}, { ...taskSettings, unexpected: true },
      ...[{ outputMode: 'auto' }, { outputMode: null }, { outputMode: 1 }, { autoRetry: 'yes' }, { maxRetries: -1 }, { maxRetries: 11 }, { maxRetries: 1.5 }, { maxRetries: '2' }, { retryDelayMs: -1 }, { retryDelayMs: 300001 }, { retryDelayMs: 0.5 }, { unexpected: true }].map(patch => ({ ...taskSettings, extraction: { ...taskSettings.extraction, ...patch } })),
      ...[{ enabled: 'yes' }, { mode: 'auto' }, { unexpected: true }].map(patch => ({ ...taskSettings, planning: { ...taskSettings.planning, ...patch } })),
      ...[{ maxToolRounds: 0 }, { maxToolRounds: 101 }, { maxToolRounds: 1.5 }, { maxToolRounds: '6' }, { maxToolRounds: null }, { recentChapterCount: -1 }, { recentChapterCount: 101 }, { recentChapterCount: 1.5 }, { recentChapterCount: '3' }, { unexpected: true }].map(patch => ({ ...taskSettings, writing: { recentChapterCount: 3, ...patch } })),
      ...[{ maxChapters: -1 }, { maxChapters: 101 }, { maxChapters: 1.5 }, { maxChapters: '5' }, { maxChapters: null }, { maxChapters: 5, unexpected: true }].map(architecture => ({ ...taskSettings, architecture })),
    ];
    for (const value of invalid) {
      expect(() => parseTaskSettings(value)).toThrow();
      const rejected = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: { ...base, taskSettings: value } });
      expect(rejected.statusCode).toBe(400); expect(ctx.settings.meta('settings')).toBe(before);
    }
    for (const extraction of [{ autoRetry: true, maxRetries: 0, retryDelayMs: 0 }, { autoRetry: true, maxRetries: 10, retryDelayMs: 300000 }]) {
      const input = { ...taskSettings, extraction: { outputMode: 'prompt', ...extraction } };
      expect(parseTaskSettings(input)).toEqual(input);
      const saved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: { ...base, taskSettings: input } });
      expect(saved.statusCode).toBe(200); expect(saved.json().taskSettings).toEqual(input);
    }
    for (const writing of [{ maxToolRounds: 1, recentChapterCount: 0 }, { maxToolRounds: 100, recentChapterCount: 100 }, { recentChapterCount: 3 }]) {
      const input = { ...taskSettings, writing };
      const saved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: { ...base, taskSettings: input } });
      expect(saved.statusCode).toBe(200); expect(saved.json().taskSettings).toEqual(input);
      expect(new SettingsStore(ctx.store.db, ctx.dataDir).get().taskSettings).toEqual(input);
    }
    for (const maxChapters of [0, 100]) {
      const input = { ...taskSettings, architecture: { maxChapters } };
      const saved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: { ...base, taskSettings: input } });
      expect(saved.statusCode).toBe(200); expect(saved.json().taskSettings.architecture).toEqual({ maxChapters });
    }
  });

  it('preserves a separately configured architecture model and parameters when an older client omits architecture fields', async () => {
    const ctx = await context();
    const input = { ...base, providers: [{ id: 'architecture', name: '召回连接', protocol: 'openai-chat', baseUrl: 'https://fixture.invalid/v1' }], architectureProviderId: 'architecture', architectureModel: 'architecture-only', modelParameters: [{ role: 'architecture', providerId: 'architecture', model: 'architecture-only', contextTokens: 128000, maxOutputTokens: 2048, temperature: 0 }], taskSettings: { ...defaultTaskSettings(), architecture: { maxChapters: 9 } } };
    const saved = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: input });
    expect(saved.statusCode).toBe(200);
    const legacy = saved.json(); delete legacy.architectureProviderId; delete legacy.architectureModel; delete legacy.taskSettings.architecture;
    legacy.modelParameters = legacy.modelParameters.filter((profile: { role?: string }) => profile.role !== 'architecture');
    const updated = await ctx.app.inject({ method: 'PUT', url: '/api/settings', cookies: ctx.cookies, payload: legacy });
    expect(updated.statusCode).toBe(200); expect(updated.json()).toMatchObject({ architectureProviderId: 'architecture', architectureModel: 'architecture-only', taskSettings: { architecture: { maxChapters: 9 } } });
    expect(updated.json().modelParameters).toContainEqual(input.modelParameters[0]);
  });
});
