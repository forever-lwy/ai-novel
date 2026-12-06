import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../server/app.js';
import { blockOrderKey, editTaskBlocks, resolvePromptLayout } from '../shared/prompt-layout.js';
import { activePromptPreset, compileTaskPrompt, defaultPromptTemplates, imageDeliveryPrompts, promptVariables, validatePromptTemplates } from '../shared/prompt-templates.js';
import { promptLayout, type PromptPreviewResult, type PromptSourceSpan } from '../shared/prompt-runtime.js';
import { exportPromptPreset, preparePromptImport } from '../shared/prompt-transfer.js';
import type { PromptBlock, PromptTask, ProviderProtocol } from '../shared/types.js';
import { withTavernPresets } from './fixtures/prompt-presets.js';

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => { app = await buildApp({ initialPassword: 'prompt-origin-fixture', dataDir: mkdtempSync(join(tmpdir(), 'novel-origins-')), startEngine: false }); });
afterAll(async () => app?.app.close());
const values = { instruction: '查看码头', mode: 'original', context: '一座灯塔', summaryText: '信使抵达港口。', imageInput: '{"kind":"cg"}' };
const block = (id: string, role: PromptBlock['role'], content: string): PromptBlock => ({ id, name: id, role, content, enabled: true });
function fixture() {
  const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general'), writing = activePromptPreset(templates, 'writing');
  general.name = '共享框架'; general.toolTransport = false;
  general.blocks = [block('框架开头', 'system', '相同文字'), { ...block('默认插槽', 'system', ''), slot: 'task' }, block('框架结尾', 'system', '最后一条框架消息')];
  writing.name = '写作版本'; writing.blocks = [block('写作规则', 'system', '相同文字'), block('本章要求', 'user', '{{instruction}}')];
  return { templates, general, writing };
}
function parts(result: PromptPreviewResult, content: string, spans: PromptSourceSpan[]) {
  let offset = 0;
  const pieces = spans.map(span => {
    const text = content.slice(offset, offset + span.length);
    offset += span.length;
    return { text, ...result.sources.origins[span.origin] };
  });
  expect(offset).toBe(content.length);
  return pieces;
}
function preview(templates: ReturnType<typeof defaultPromptTemplates>, task: PromptTask, protocol: ProviderProtocol, variables = values) {
  return app.engine.previewPrompt({ templates, task, variables, protocol, runtime: {} });
}

it('places each whole task once at its own slot, including fallback, copy/import and standalone', () => {
  const { templates, general, writing } = fixture();
  general.blocks.unshift({ ...block('写作插槽', 'system', ''), slot: 'writing' });
  general.blocks.push({ ...block('架构插槽', 'system', ''), slot: 'architecture' });
  const labels = (task: PromptTask) => resolvePromptLayout(activePromptPreset(templates, task), task, general).map(item => item.block.name);
  expect(labels('writing').slice(-2)).toEqual(['框架开头', '框架结尾']);
  expect(labels('architecture').slice(0, 2)).toEqual(['框架开头', '框架结尾']);
  expect(labels('compression')[0]).toBe('框架开头'); expect(labels('compression').at(-1)).toBe('框架结尾');
  expect(labels('writing').filter(name => name === '写作规则')).toHaveLength(1);
  const layout = resolvePromptLayout(writing, 'writing', general).filter(item => item.layer === 'task');
  const boundary = layout.find(item => item.block.runtimeKey === 'boundary')!;
  const next = [{ ...boundary.block, content: '只用于这份写作预设' }, ...layout.filter(item => item !== boundary).map(item => item.block)];
  Object.assign(writing, editTaskBlocks(writing, layout, next, new Set()));
  expect(writing.taskOrder?.[0]).toBe(blockOrderKey(boundary.block));
  expect(compileTaskPrompt(templates, 'writing', values).messages[0].content).toBe('只用于这份写作预设');
  const copy = preparePromptImport(JSON.stringify(exportPromptPreset(templates, 'writing')), defaultPromptTemplates()).templates;
  expect(compileTaskPrompt(copy, 'writing', values).messages[0].content).toBe('只用于这份写作预设');
  writing.useGeneral = false;
  const alone = compileTaskPrompt(templates, 'writing', values);
  expect(alone.messages[0].content).toBe('只用于这份写作预设'); expect(alone.system).not.toContain('最后一条框架消息');
});

it('honors legacy wording and positions without exposing them in the framework or overwriting another task or a dormant preset', () => {
  const { templates, general, writing } = fixture();
  general.variables = { tone: '旧框架{{instruction}}' }; writing.variables = { tone: '本任务变量' };
  const original = promptLayout(writing, 'writing').find(item => item.runtimeKey === 'boundary')!;
  const { taskRule: _flag, ...old } = original;
  writing.blocks.push({ ...old, content: '原独立版本' });
  general.blocks.unshift({ ...old, content: '原规则 {{tone}}' });
  const archived = JSON.stringify(general);
  expect(promptLayout(general, 'general').some(b => b.runtimeKey)).toBe(false);
  const result = preview(templates, 'writing', 'openai-chat');
  expect(parts(result, result.messages[0].content, result.sources.messages[0])).toEqual([expect.objectContaining({ scope: 'general', legacy: true, text: '原规则 旧框架{{instruction}}' })]);
  const entries = resolvePromptLayout(writing, 'writing', general).filter(item => item.layer === 'task');
  const change = entries.map(item => item.block.runtimeKey === 'boundary' ? { ...item.block, content: item.block.content + '，已修订' } : item.block);
  const untouched = structuredClone(writing);
  Object.assign(writing, editTaskBlocks(writing, entries, change, new Set()));
  expect(validatePromptTemplates(templates)).toBeTruthy();
  expect(compileTaskPrompt(templates, 'writing', values).messages[0].content).toBe('原规则 旧框架{{instruction}}，已修订');
  expect(writing.variables.tone).toBe('本任务变量'); expect(JSON.stringify(general)).toBe(archived);
  expect(preview(templates, 'writing', 'openai-chat').sources.origins).toContainEqual(expect.objectContaining({ scope: 'writing', blockId: old.id }));
  untouched.useGeneral = false; expect(resolvePromptLayout(untouched, 'writing', general).find(item => item.block.runtimeKey === 'boundary')?.block.content).toBe('原独立版本');
  const previous = structuredClone(templates); general.blocks.push({ ...block('专用插槽', 'system', ''), slot: 'image' });
  delete previous.layoutVersion; previous.presets.writing[0] = untouched;
  const saved = validatePromptTemplates(previous, templates);
  expect(saved.general!.presets[0].blocks.some(b => b.slot === 'image')).toBe(true);
  expect(saved.presets.writing[0].blocks.find(b => b.runtimeKey === 'boundary')?.content).toBe(writing.blocks.find(b => b.runtimeKey === 'boundary')?.content);
});

it('keeps a legacy image rule usable when its framework variable is removed or conflicts with an image input', () => {
  const { templates, general } = fixture();
  general.variables = { imageSystemPrompt: '旧画风{{picturePrompt}}' };
  const image = activePromptPreset(templates, 'image');
  const { taskRule, ...pixel } = promptLayout(image, 'image').find(b => b.runtimeKey === 'pixelPrompt')!;
  general.blocks.push({ ...pixel, content: '{{imageSystemPrompt}} / {{picturePrompt}}' });
  const draft = structuredClone(templates);
  delete draft.general!.presets[0].variables;
  const saved = validatePromptTemplates(draft, templates);
  expect(saved.general!.presets[0].variables).toBeUndefined();
  expect(imageDeliveryPrompts(saved).compose('🕯️灯塔', '', [])).toBe('旧画风{{picturePrompt}} / 🕯️灯塔');
  const task = activePromptPreset(saved, 'image');
  const entries = resolvePromptLayout(task, 'image', saved.general!.presets[0]).filter(item => item.layer === 'task');
  Object.assign(task, editTaskBlocks(task, entries, entries.map(item => item.block.runtimeKey === 'pixelPrompt' ? { ...item.block, content: '人物 · ' + item.block.content } : item.block), new Set(promptVariables.image.map(item => item.key))));
  expect(validatePromptTemplates(saved)).toBeTruthy();
  expect(imageDeliveryPrompts(saved).compose('🕯️灯塔', '', [])).toBe('人物 · 旧画风{{picturePrompt}} / 🕯️灯塔');
});

describe.each<ProviderProtocol>(['openai-chat', 'openai-responses', 'claude', 'gemini'])('%s actual preview origins', protocol => {
  it('distinguishes identical text across owners and attributes material fallback and the RPG reminder', () => {
    const { templates, writing } = fixture();
    const rules = promptLayout(writing, 'writing');
    writing.blocks.push({ ...rules.find(b => b.runtimeKey === 'budget')!, content: '本轮预算 {{targetWords}}' },
      { ...rules.find(b => b.runtimeKey === 'chapterGuide')!, enabled: false });
    const result = app.engine.previewPrompt({ task: 'writing', templates, protocol, runtime: {}, variables: { ...values, mode: 'rpg', maxWords: '800', chapterGuide: '必须交接的独立大纲' } });
    const all = result.messages.flatMap((msg, i) => parts(result, msg.content, result.sources.messages[i]));
    expect(all.filter(p => p.text.trim() === '相同文字').map(p => [p.scope, p.presetName, p.name])).toEqual([['general', '共享框架', '框架开头'], ['writing', '写作版本', '写作规则']]);
    expect(all).toContainEqual(expect.objectContaining({ scope: 'material', text: expect.stringContaining('必须交接的独立大纲') }));
    expect(all).toContainEqual(expect.objectContaining({ scope: 'writing', name: '本章累计字数提醒', text: expect.stringContaining('本轮预算 800') }));
    expect(result.body).not.toMatch(/novelPreview|共享框架|写作版本/);
  });
  it('attributes archives, Reborn fragments and nested image reference instructions in the final destinations', () => {
    const templates = withTavernPresets(), writing = activePromptPreset(templates, 'writing');
    writing.generalPresetId = 'tavern-reborn-v23';
    const reborn = preview(templates, 'writing', protocol);
    const fragments = reborn.messages.flatMap((msg, i) => parts(reborn, msg.content, reborn.sources.messages[i]));
    expect(fragments.some(p => p.scope === 'interface' && p.name.includes('Reborn'))).toBe(true);
    expect(fragments.some(p => p.scope === 'writing' && p.blockId)).toBe(true);
    const image = activePromptPreset(templates, 'image'); image.generalPresetId = 'tavern-linux-v13';
    const result = preview(templates, 'image', protocol);
    const arch = result.tools.findIndex(tool => tool.description.includes('IMAGE_PROMPT_OPTIMIZATION'));
    expect(arch).toBeGreaterThanOrEqual(0);
    const tool = result.tools[arch];
    const archived = parts(result, tool.description, result.sources.tools[arch].description);
    expect(archived).toContainEqual(expect.objectContaining({ scope: 'image', presetId: image.id, text: expect.stringContaining('IMAGE_PROMPT_OPTIMIZATION') }));
    const fields = parts(result, JSON.stringify(tool.parameters, null, 2), result.sources.tools[arch].parameters);
    expect(fields.some(p => p.scope === 'image' && p.name === '原生结果工具与任务格式')).toBe(true);
    const pixels = parts(result, result.imagePrompt!, result.sources.imagePrompt!);
    for (const name of ['最终生图提示词', '最终生图的参考图顺序', '参考图编号与说明', '参考立绘的使用指导']) expect(pixels).toContainEqual(expect.objectContaining({ scope: 'image', name }));
    expect(result.body).not.toContain('novelPreview');
  });
});
