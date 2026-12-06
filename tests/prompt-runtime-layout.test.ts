import { describe, expect, it } from 'vitest';
import { activePromptPreset, compileTaskPrompt, defaultPromptTemplates, imageDeliveryPrompts, validatePromptTemplates } from '../shared/prompt-templates.js';
import { compactPromptLayout, promptLayout, runtimeRules, type RuntimePromptKey } from '../shared/prompt-runtime.js';
import { exportPromptPreset, preparePromptImport } from '../shared/prompt-transfer.js';
import { buildRequestSnapshot, structuredRequest } from '../server/providers.js';
import type { PromptBlock, ProviderProtocol } from '../shared/types.js';

const values = { context: '原文{{projectTitle}}', projectTitle: '灯塔', instruction: '在港口见面。', mode: 'original' };
const config = (protocol: ProviderProtocol) => ({ id: 'local', name: '本地', model: 'model', protocol, baseUrl: 'https://fixture.invalid', contextTokens: 64000, maxOutputTokens: 4000 });
const rule = (key: RuntimePromptKey, patch: Partial<PromptBlock> = {}): PromptBlock => ({
  id: 'runtime-' + key, runtimeKey: key, name: runtimeRules[key].name, role: runtimeRules[key].role, enabled: true, content: runtimeRules[key].content, ...patch,
});

describe.each<ProviderProtocol>(['openai-chat', 'openai-responses', 'gemini', 'claude'])('%s editable runtime rules', protocol => {
  it('moves conditional rules across the task slot and never restores old text on the wire', () => {
    const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general');
    // v5 is explicitly bound. Changing the global selection must not redirect edits.
    templates.general!.selected = templates.general!.presets[1].id;
    templates.presets.architecture[0].generalPresetId = general.id;
    general.blocks.unshift(rule('architectureReview', { content: '第一条 {{projectTitle}}' }));
    general.blocks.push(rule('illustrations', { content: '绘图指导 {{#cg}}仅画场景{{/cg}}{{#portrait}}仅画人物{{/portrait}}' }), rule('architectureFormat', { enabled: false }));
    const compile = (cg: boolean) => compileTaskPrompt(templates, 'architecture', values, { illustrations: { cg, portrait: false } });
    const request = compile(true);
    expect(request.messages[0]).toEqual({ role: 'system', content: '第一条 灯塔' });
    expect(request.system.indexOf('绘图指导 仅画场景')).toBeGreaterThan(request.system.indexOf('# 章节架构'));
    const wire = buildRequestSnapshot(config(protocol), request).body;
    for (const text of ['第一条 灯塔', '绘图指导 仅画场景']) expect(wire.split(text)).toHaveLength(2);
    for (const text of ['# 资料边界与查询', '# 插画任务', '# 正文阶段', '仅画人物']) expect(wire).not.toContain(text);
    expect(compile(false).system).not.toContain('绘图指导');
    expect(compileTaskPrompt(templates, 'image', { imageInput: '{"kind":"cg"}' }).system).not.toContain('第一条');
  });

  it('honors editable JSON and archive delivery instructions through the provider adapter', () => {
    const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general');
    general.toolTransport = false;
    general.blocks.unshift(rule('json', { role: 'user', content: '自定输出格式' }));
    const request = compileTaskPrompt(templates, 'compression', { summaryText: '大雨。' });
    expect(structuredRequest(request)).toBe(request);
    expect(buildRequestSnapshot(config(protocol), structuredRequest(request)).body).toContain('自定输出格式');
    expect(request.system).not.toContain('本次返回必须是');
    general.toolTransport = true; general.responseCarrier = { name: 'submit', field: 'data', archive: true };
    general.blocks.push(rule('archiveJson', { content: '交给 {{carrierName}} 的 {{carrierField}}' }), rule('archiveRequest', { content: '自定归档请求' }));
    const wire = buildRequestSnapshot(config(protocol), structuredRequest(compileTaskPrompt(templates, 'compression', { summaryText: '大雨。' }))).body;
    expect(wire).toContain('交给 submit 的 data'); expect(wire).toContain('自定归档请求');
    expect(wire).not.toContain('本次使用 submit 工具'); expect(wire).not.toContain('工具说明中的完整任务和归档资料执行');
  });

  it('uses the configured recovery text and order with the actual draft and returned data', () => {
    const templates = defaultPromptTemplates();
    activePromptPreset(templates, 'general').blocks.push(rule('resume', { content: '续接 {{savedDraft}}' }), rule('recovered', { content: '已读 {{returnedTools}}' }), rule('review', { enabled: false }));
    const request = compileTaskPrompt(templates, 'writing', values);
    const wire = buildRequestSnapshot(config(protocol), { ...request, resumeDraft: '草稿{{savedDraft}}', recoveredToolResults: [{ name: 'read', result: '已查资料' }] }).body;
    expect(wire.indexOf('已读')).toBeGreaterThan(wire.indexOf('续接 草稿{{savedDraft}}'));
    expect(wire).toContain('已查资料'); expect(wire).not.toContain('# 工具结果复核'); expect(wire).not.toContain('本次继续同一章');
  });
});

it('preserves order, edits and disabled rules through imports and an older settings form', () => {
  const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general');
  const legacy = structuredClone(templates);
  const layout = promptLayout(general, 'general');
  expect(compactPromptLayout(layout)).toEqual(general.blocks);
  const index = layout.findIndex(block => block.runtimeKey === 'boundary');
  const [boundary] = layout.splice(index, 1); boundary.enabled = false; layout.unshift(boundary);
  general.blocks = compactPromptLayout(layout);
  const { chapterRule: _p, ...presets } = legacy.presets, { chapterRule: _s, ...selected } = legacy.selected;
  expect(validatePromptTemplates({ ...legacy, presets, selected }, templates).general).toEqual(templates.general);
  const imported = preparePromptImport(JSON.stringify(exportPromptPreset(templates, 'writing')), defaultPromptTemplates());
  expect(imported.kind).toBe('preset');
  expect(compileTaskPrompt(imported.templates, 'writing', values).system).not.toContain('# 资料边界与查询');
  const standalone = activePromptPreset(imported.templates, 'writing'); standalone.useGeneral = false;
  standalone.blocks.push(rule('boundary', { content: '独立规则' }));
  expect(compileTaskPrompt(imported.templates, 'writing', values).system).toContain('独立规则');
});

it('applies the image layout to optimizer guidance, final pixels and ordered labels independently', () => {
  const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general');
  general.blocks.unshift(rule('pixelReferences', { content: '画面参考\n{{referenceList}}' }), rule('imageScene', { content: '只绘目标瞬间' }));
  general.blocks.push(rule('pixelStyle', { enabled: false }), rule('portraitLabel', { content: '人物 {{characterName}}' }), rule('referenceLabel', { content: '{{referenceNumber}}. {{referenceLabel}}' }));
  const compiled = compileTaskPrompt(templates, 'image', { imageInput: '{"kind":"cg"}' });
  expect(compiled.system).toContain('只绘目标瞬间'); expect(compiled.system).not.toContain(runtimeRules.imageScene.content);
  const delivery = imageDeliveryPrompts(templates);
  expect(delivery.compose('原提示{{pictureStyle}}', '水彩', [delivery.portraitLabel('甲'), delivery.portraitLabel('乙')])).toBe('画面参考\n1. 人物 甲\n2. 人物 乙\n\n原提示{{pictureStyle}}');
});

it('places multiple general rules between active task messages, including after a copied or shorter task', () => {
  const templates = defaultPromptTemplates(), general = activePromptPreset(templates, 'general');
  const writing = activePromptPreset(templates, 'writing');
  writing.blocks = [
    { id: 'first', name: '素材', role: 'user', content: '第一段素材', enabled: true },
    { id: 'off', name: '停用', role: 'user', content: '已停用', enabled: false },
    { id: 'last', name: '要求', role: 'user', content: '最后的要求', enabled: true },
  ];
  general.blocks.push(rule('boundary', { content: '夹在中间', taskPosition: 1 }), rule('stage', { content: '任务末尾', taskPosition: 80 }));
  const expected = ['第一段素材', '夹在中间', '最后的要求', '任务末尾'];
  const check = (config: typeof templates) => expect(compileTaskPrompt(config, 'writing', values).messages.map(message => message.content).filter(text => expected.includes(text))).toEqual(expected);
  check(templates);
  const imported = preparePromptImport(JSON.stringify(exportPromptPreset(templates, 'writing')), defaultPromptTemplates());
  check(imported.templates);
});
