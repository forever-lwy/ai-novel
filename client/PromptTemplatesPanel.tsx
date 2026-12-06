import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Copy, Download, GripVertical, Pencil, Plus, RotateCcw, Trash2, Upload } from 'lucide-react';
import type { Mode, PromptBlock, PromptFeature, PromptPreset, PromptScope, PromptTask, PromptTemplateSettings, PromptTextFilter, ProviderProtocol, Settings } from '../shared/types';
import { isImageDeliveryRule, isTurnTemplate, promptBlockStage, promptLayout, retainRuntimeBlocks, ruleVariables, runtimeRules, type PromptOrigin, type PromptSourceSpan, type PromptPreviewInput, type PromptPreviewResult } from '../shared/prompt-runtime';
import { blockOrderKey, editTaskBlocks, legacyRuleVariables, resolvePromptLayout } from '../shared/prompt-layout';
import { normalizeTaskSettings } from '../shared/task-settings';
import { normalizeImageSettings } from '../shared/image-settings';
import { formatContinuationAnchor, formatExtractionIndex, formatRecentChapters } from '../shared/prompt-materials';
import { formatSerializedPromptMaterial } from '../shared/prompt-readable-variables';
import { api } from './api';
import { activePromptPreset, boundPromptFramework, compilePrompt, defaultPromptTemplates, promptPresetList, promptPresetVariables, promptScopeLabels, promptScopes, promptTaskLabels, promptTasks, promptVariables, validatePromptTemplates } from '../shared/prompt-templates';
import { clonePromptPreset as clonePreset, exportPromptPreset, exportPromptTemplates, preparePromptImport, PROMPT_TRANSFER_BYTE_LIMIT } from '../shared/prompt-transfer';
import { Modal, Notice } from './ui';

const roleLabels = { system: '系统', user: '用户', assistant: '助手' };
function SourceText({ text, spans, origins }: { text: string; spans: PromptSourceSpan[]; origins: PromptOrigin[] }) {
  let offset = 0;
  return <>{spans.map(({ length, origin }, index) => {
    const source = origins[origin];
    const part = text.slice(offset, offset + length); offset += length;
    const scope = source.legacy ? '旧通用预设' : source.scope === 'material' ? '任务材料' : source.scope === 'interface' ? '接口' : promptScopeLabels[source.scope];
    return <div className="prompt-source-part" key={index}><small aria-label="段落来源">{[scope, source.presetName, source.name, source.builtin ? '内置规则' : ''].filter(Boolean).join(' · ')}</small><pre>{part}</pre></div>;
  })}</>;
}
const modeLabels: Record<Mode, string> = { original: '原创', continuation: '续写', fanfiction: '同人', rewrite: '改写', rpg: '穿越小说 · RPG' };
const modes = Object.keys(modeLabels) as Mode[];
const featureLabels: Record<PromptFeature, string> = { snow: '雪融雪降 · 长文本填充', literal: '原样填充文本（不展开变量）', tavern: '酒馆宏（预设文本内展开）', 'cot-three': '三段输出结构', 'cot-single': '单段输出结构', 'defense-normal': '普通防空回尾段', 'defense-laoda': '牢大防空回尾段', 'defense-v08': 'v0.8 短启动占位（工具模式跳过）' };
const protocolLabels: Record<ProviderProtocol, string> = { 'openai-chat': 'OpenAI Chat', 'openai-responses': 'OpenAI Responses', gemini: 'Gemini', claude: 'Claude' };
type Naming = { kind: 'preset' | 'block' | 'import'; operation: 'create' | 'copy' | 'rename' | 'import'; name: string; blockId?: string;
  imported?: { task: PromptScope; templates: PromptTemplateSettings; presetId: string; generalPresetId?: string; generalName?: string } };

function sampleValue(task: PromptTask, key: string) {
  if (key === 'sourceText' && task === 'chapterNaming') return JSON.stringify({ text: '信使在雨夜的码头发现了一只怀表。' });
  if (key === 'sourceText' && task === 'chapterTitles') return JSON.stringify({ chapters: [{ chapterId: 'sample', title: '旧章名', beginning: '雨夜的码头', ending: '他收起了怀表。' }], instruction: '' });
  if (key === 'sourceText' && task === 'chapterRule') return JSON.stringify({ titles: ['第一章 雨夜', '第二章 码头'], instruction: '' });
  if (task === 'imagePlacement') return key === 'scenes' ? '[{"id":"sample","sceneDescription":"信使拾起怀表"}]' : '[1] 信使拾起了怀表。';
  if (task === 'authorStyle' && key === 'sourceText') return '从取景、动词和停顿中找出可以换题材使用的写法。\n\n小说正文片段\n雨住了。信使拧干袖口，才把敲门的手抬起来。门里问是谁。他又拧了一回袖口。';
  if (task === 'architecture' && key === 'sourceText') return '';
  if (task === 'extraction' && key === 'context') return '名称对照：[{"kind":"character","name":"林舟","aliases":[]}]\n尚未揭晓的伏笔索引：[]';
  const samples: Record<string, string> = {
    authorStyle: '',
    mode: 'original', title: '雾港来信', projectTitle: '雾港来信', premise: '一位年轻的信使在封港前收到一封寄给失踪船长的信。',
    instruction: '让信使在码头发现第一个线索，注意环境描写，暂时不要揭晓船长的去向。', maxWords: '1500',
    chapterGuide: '从火漆的颜色认出来信，先迟疑，再拆信。', writingReferences: '', turnContext: '', chapterCatalog: '[{"key":"sample-letter","collection":"story","title":"船长的来信","summary":"信使见过船长使用的蓝色火漆。"}]', rpgContext: '', maxChapters: '',
    chapterTitle: '雨夜码头', chapterNumber: '待写章节', chapterIndex: '', chapterCount: '', chapterId: 'sample-chapter',
    text: '雨水浸透了信使的斗篷。他把盖着蓝色火漆的信藏进怀里，沿着码头寻找失踪船长。',
    paragraphs: '1. 雨水浸透了信使的斗篷。\n2. 他把盖着蓝色火漆的信藏进怀里，沿着码头寻找失踪船长。',
    summaries: '第一章：信使收到船长失踪前寄出的信，决定赶往码头。', summary: '信使在雨夜来到码头寻找失踪船长。',
    context: '小说设定：一位年轻的信使在封港前收到一封寄给失踪船长的信。\n世界观：沿海港城，近代航海背景。\n角色：年轻信使林舟。\n已发生剧情：林舟收到神秘来信。',
    storyMaterials: '小说设定：一位年轻的信使在封港前收到一封寄给失踪船长的信。\n世界观：沿海港城，近代航海背景。\n角色：年轻信使林舟。\n已发生剧情：林舟收到神秘来信。',
    worldview: '沿海港城，近代航海背景。', locked: '林舟没有超自然能力。', outline: '第二章：在码头找到船长留下的物件。',
    entities: '[]', relations: '[]', foreshadows: '[]', schema: '{ "summary": "本章摘要", "entities": [], "relations": [], "foreshadows": [] }',
    endChapter: '5', blockText: '[1] 雨水浸透了林舟的斗篷。\n[2] 他把盖着蓝色火漆的信藏进怀里，沿着码头寻找失踪船长。',
    summaryText: '第一章：林舟收到船长失踪前寄出的信，决定赶往码头。\n第二章：林舟在雨夜码头找到船长遗失的怀表。',
    worldRules: '[]', mainCharacters: '[{"name":"林舟","description":"没有超自然能力的年轻信使"}]', mainCharacterRelations: '[]',
    unrevealedForeshadows: '[]', plotSummaries: '第一章：林舟收到船长失踪前寄出的信，决定赶往码头。',
    recentChapters: '林舟拿着神秘来信，在城门关闭之前赶到了雾港。', currentChapterPlan: '{"chapter":2,"title":"雨夜码头","goal":"在码头发现船长留下的怀表"}',
    writingTarget: '从最近保存的正文结尾接着写下一章，只写当前这一章。', sourceText: '雨水浸透了林舟的斗篷。他沿着码头寻找失踪船长。', originalReference: '',
    imageInput: '{"kind":"cg","material":"林舟身披深灰斗篷，站在雨夜的码头查看怀表。","storyContext":"此前他冒雨来到码头寻找船主。本章前文交代了深灰斗篷和怀表的来历，后文是他收起怀表离开；只绘制发现怀表的瞬间。","instruction":"画出发现怀表的一刻","stylePrompt":"自然光，写实插画","characters":[],"references":[],"config":{"size":"1024x1024"},"allowed":{"dimensionMode":"size","sizes":["1024x1024"],"maxCharacterReferences":0}}', imageSystemPrompt: '', maxCharacterReferences: '0',
  };
  const anchor = { chapterId: 'sample-chapter', title: '雾港来信', ending: samples.recentChapters };
  const readable = {
    storyMaterialsText: samples.storyMaterials,
    recentChaptersText: formatRecentChapters([{ chapterId: anchor.chapterId, title: anchor.title, text: samples.recentChapters }]),
    continuationAnchorText: formatContinuationAnchor(anchor),
    extractionIndexText: formatExtractionIndex([{ kind: 'character', name: '林舟', aliases: [] }], []),
    imageInputText: formatSerializedPromptMaterial(samples.imageInput),
  };
  if (key === 'continuationAnchor') return JSON.stringify(anchor);
  if (key === 'contextText') return `# 故事资料\n${readable.storyMaterialsText}\n\n# 最近章节原文\n${readable.recentChaptersText}\n\n# 续写起点\n${readable.continuationAnchorText}`;
  return readable[key as keyof typeof readable] ?? samples[key] ?? `示例${key}`;
}

export function PromptTemplatesPanel({ settings, onChange, disabled = false, embedded = false, projectScope = false, inherited = false }: { settings: Settings; onChange: (settings: Settings) => void; disabled?: boolean; embedded?: boolean; projectScope?: boolean; inherited?: boolean }) {
  const [task, setTask] = useState<PromptScope>('writing');
  const [generalPreviewTask, setGeneralPreviewTask] = useState<PromptTask>('writing');
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [naming, setNaming] = useState<Naming | null>(null);
  const [collectionImport, setCollectionImport] = useState<PromptTemplateSettings>();
  const [importText, setImportText] = useState('');
  const [expandedBlock, setExpandedBlock] = useState('');
  const [blockSearch, setBlockSearch] = useState('');
  const [editingGeneralId, setEditingGeneralId] = useState('');
  const [pictureSource, setPictureSource] = useState('optimizer');
  const [illustrationPreview, setIllustrationPreview] = useState('settings');
  const [pictureSample, setPictureSample] = useState('信使在雨夜的码头拾起怀表。');
  const [imageSystemSample, setImageSystemSample] = useState<string>();
  const [stylePhase, setStylePhase] = useState<'fragment' | 'merge'>('fragment');
  const [insertBlock, setInsertBlock] = useState('');
  const [draggedBlock, setDraggedBlock] = useState('');
  const [protocolOverride, setProtocolOverride] = useState<ProviderProtocol | ''>('');
  const [resetTarget, setResetTarget] = useState<{ presetId: string; defaultId: string }>();
  const [rpgSample, setRpgSample] = useState({ character: { kind: 'original' as 'original' | 'existing', name: '林舟', description: '没有超自然能力的年轻信使。' }, entryInstruction: '从雨夜码头进入故事。' });
  const [chapterAnswer, setChapterAnswer] = useState('');
  const [compiledPreview, setCompiledPreview] = useState<{ key: string; result?: PromptPreviewResult; error?: string }>();
  const [samples, setSamples] = useState(() => Object.fromEntries(promptTasks.map(task => [
    task, Object.fromEntries(promptVariables[task].map(({ key }) => [key, sampleValue(task, key)])),
  ])) as Record<PromptTask, Record<string, string>>);
  const fileInput = useRef<HTMLInputElement>(null);
  const textareas = useRef(new Map<string, HTMLTextAreaElement>());
  const currentSettings = useRef(settings);
  currentSettings.current = settings;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const templates = settings.promptTemplates || defaultPromptTemplates();
  const previewTask = task === 'general' ? generalPreviewTask : task;
  const presets = promptPresetList(templates, task);
  const selectedPreset = activePromptPreset(templates, task);
  const storedPreset = task === 'general' && editingGeneralId ? presets.find(value => value.id === editingGeneralId) ?? selectedPreset : selectedPreset;
  const framework = boundPromptFramework(templates, storedPreset);
  const taskEntries = task === 'general' ? [] : resolvePromptLayout(storedPreset, task, framework).filter(entry => entry.layer === 'task');
  const preset = { ...storedPreset, blocks: task === 'general' ? promptLayout(storedPreset, task) : taskEntries.map(entry => entry.block) };
  const targetBlock = preset.blocks.find(block => block.id === insertBlock) || preset.blocks[0];
  const variables = isTurnTemplate(targetBlock?.runtimeKey) ? [] : promptPresetVariables(task, preset).filter(variable =>
    !isImageDeliveryRule(targetBlock?.runtimeKey) || Object.hasOwn(preset.variables ?? {}, variable.key));
  if (targetBlock?.runtimeKey) for (const key of ruleVariables(targetBlock.runtimeKey)) {
    if (!variables.some(variable => variable.key === key)) variables.push({ key, label: '此块的条件或素材' });
  }
  const previewPreset = activePromptPreset(templates, previewTask);
  const actualFramework = boundPromptFramework(templates, previewPreset);
  const dedicatedSlot = preset.blocks.find(block => block.slot === generalPreviewTask);
  const frameworkText = (block: PromptBlock) => !block.slot && block.taskPosition === undefined;
  const preceding = dedicatedSlot && preset.blocks.slice(0, preset.blocks.indexOf(dedicatedSlot)).filter(frameworkText).at(-1);
  let validationError = '';
  try { validatePromptTemplates(templates); } catch (error) { validationError = (error as Error).message; }
  const providerId = {
    writing: settings.writingProviderId, extraction: settings.extractionProviderId, compression: settings.planningProviderId,
    image: settings.imageSettings?.promptProviderId || settings.planningProviderId || settings.writingProviderId,
    architecture: settings.architectureProviderId || settings.writingProviderId,
    authorStyle: settings.extractionProviderId || settings.writingProviderId,
    chapterNaming: settings.writingProviderId, imagePlacement: settings.imagePlacementProviderId || settings.extractionProviderId,
    chapterTitles: settings.extractionProviderId || settings.writingProviderId || settings.planningProviderId,
    chapterRule: settings.extractionProviderId || settings.writingProviderId || settings.planningProviderId,
  }[previewTask];
  const protocol = protocolOverride || settings.providers.find(provider => provider.id === providerId)?.protocol || 'openai-chat';
  const images = normalizeImageSettings(settings.imageSettings);
  const previewTemplates = task === 'general' ? { ...templates, presets: { ...templates.presets, [previewTask]: templates.presets[previewTask].map(value => value.id === templates.selected[previewTask] ? { ...value, useGeneral: true, generalPresetId: preset.id } : value) } } : templates;
  const taskSettings = normalizeTaskSettings(settings.taskSettings);
  const previewVariables = previewTask === 'architecture' ? { ...samples.architecture, maxChapters: samples.architecture.maxChapters || String(taskSettings.architecture.maxChapters) }
    : previewTask === 'image' ? { ...samples.image, imageSystemPrompt: imageSystemSample ?? images.promptSystemPrompt?.trim() ?? '' }
    : samples[previewTask];
  const previewRpg = (previewTask === 'writing' || previewTask === 'architecture') && previewVariables.mode === 'rpg';
  const previewInput: PromptPreviewInput = { task: previewTask, templates: previewTemplates, variables: previewVariables, protocol, imageSettings: images,
    ...(previewTask === 'image' ? { imageExample: { prompt: pictureSample, fromWriting: pictureSource === 'writing' } } : {}), runtime: {
    extractionOutputMode: taskSettings.extraction.outputMode, ...(previewTask === 'authorStyle' ? { authorStylePhase: stylePhase } : {}),
    ...(previewTask === 'writing' ? { writingTargetType: previewVariables.mode === 'rewrite' ? 'selection' : 'continuation' } : {}),
    illustrations: illustrationPreview === 'settings'
      ? { portrait: Boolean(images.providerId && images.model && images.autoPortrait), cg: Boolean(images.providerId && images.model && images.autoCG) }
      : { portrait: ['portrait', 'both'].includes(illustrationPreview), cg: ['cg', 'both'].includes(illustrationPreview) },
    ...(previewRpg ? { rpg: rpgSample, chapterAnswer } : {}),
  } };
  let compileError = '';
  try { compilePrompt(previewTemplates, previewTask, previewVariables, previewInput.runtime); } catch (error) { compileError = (error as Error).message; }
  const previewKey = JSON.stringify(previewInput);
  const preview = compiledPreview?.key === previewKey ? compiledPreview.result : undefined;
  const previewError = compileError || (compiledPreview?.key === previewKey ? compiledPreview.error : '');
  useEffect(() => {
    if (compileError) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api<PromptPreviewResult>('/settings/prompt-preview', { method: 'POST', body: previewKey, signal: controller.signal })
        .then(result => {
          if (!result || !Array.isArray(result.messages) || !Array.isArray(result.sources?.messages) || !Array.isArray(result.tools) || typeof result.body !== 'string') throw new Error('预览响应不完整，请刷新页面后重试。');
          JSON.parse(result.body);
          if (!controller.signal.aborted) setCompiledPreview({ key: previewKey, result });
        })
        .catch(error => { if (!controller.signal.aborted) setCompiledPreview({ key: previewKey, error: (error as Error).message }); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [previewKey, compileError]);

  function change(next: PromptTemplateSettings) { if (disabledRef.current) return; setActionError(''); setFeedback(''); onChange({ ...currentSettings.current, promptTemplates: { ...next, layoutVersion: 1 } }); }
  function replaceScope(nextPresets: PromptPreset[], selected = selectedPreset.id) {
    change(task === 'general' ? { ...templates, general: { ...templates.general, presets: nextPresets, selected } } : { ...templates, presets: { ...templates.presets, [task]: nextPresets }, selected: { ...templates.selected, [task]: selected } });
  }
  function updatePreset(patch: Partial<PromptPreset>) {
    if (!patch.blocks && patch.useGeneral && storedPreset.useGeneral === false && storedPreset.blocks.some(block => block.runtimeKey && !block.taskRule)) {
      // Binding a previously standalone preset keeps the rules the author was editing.
      const visible = new Set(taskEntries.map(entry => blockOrderKey(entry.block)));
      patch = { ...patch, blocks: storedPreset.blocks.map(block => block.runtimeKey && visible.has(blockOrderKey(block)) ? { ...block, taskRule: true } : block),
        taskOrder: taskEntries.map(entry => blockOrderKey(entry.block)) };
    }
    if (patch.blocks && task === 'general') {
      patch = { ...patch, blocks: retainRuntimeBlocks(patch.blocks, storedPreset.blocks) };
    } else if (patch.blocks && task !== 'general' && !Object.hasOwn(patch, 'useGeneral')) {
      patch = { ...patch, ...editTaskBlocks(storedPreset, taskEntries, patch.blocks, new Set(promptVariables[task].map(item => item.key))) };
    }
    if (task === 'general' && Object.hasOwn(patch, 'variables')) patch.legacyRuleVariables = legacyRuleVariables(storedPreset, { ...storedPreset, ...patch });
    replaceScope(presets.map(value => value.id === preset.id ? { ...value, ...patch } : value));
  }
  function updateBlock(id: string, patch: Partial<PromptBlock>) {
    const target = { ...preset.blocks.find(block => block.id === id)!, ...patch };
    const group = target.feature?.startsWith('cot-') ? 'cot-' : target.feature?.startsWith('defense-') ? 'defense-' : undefined;
    updatePreset({ blocks: preset.blocks.map(block => block.id === id ? target : target.enabled && group && block.feature?.startsWith(group) ? { ...block, enabled: false } : block) });
  }
  function selectTask(value: PromptScope) { setTask(value); setBlockSearch(''); setEditingGeneralId(''); setActionError(''); setFeedback(''); setInsertBlock(''); setExpandedBlock(''); }
  function addPreset(copy = false) {
    setNaming({ kind: 'preset', operation: copy ? 'copy' : 'create', name: copy ? `${preset.name}（副本）`.slice(0, 100) : `新预设 ${presets.length + 1}` });
  }
  function submitName(event: FormEvent) {
    event.preventDefault(); event.stopPropagation(); if (!naming || disabledRef.current || !naming.name.trim() || naming.name.trim().length > 100) return;
    const name = naming.name.trim();
    if (naming.kind === 'import' && naming.imported) {
      const incoming = naming.imported; const next = structuredClone(incoming.templates);
      const list = promptPresetList(next, incoming.task); list.find(value => value.id === incoming.presetId)!.name = name;
      if (incoming.generalPresetId) {
        const generalName = incoming.generalName?.trim(); if (!generalName || generalName.length > 100) return;
        next.general!.presets.find(value => value.id === incoming.generalPresetId)!.name = generalName;
      }
      try { validatePromptTemplates(next); } catch (error) { setActionError(`导入失败：${(error as Error).message}`); setNaming(null); return; }
      change(next); selectTask(incoming.task); setImportText(''); setFeedback(`已新增“${name}”。点击“保存设置”后生效。`);
    } else if (naming.kind === 'preset') {
      if (naming.operation === 'rename') updatePreset({ name });
      else {
        const next = clonePreset(naming.operation === 'copy' ? storedPreset : activePromptPreset(defaultPromptTemplates(), task), name);
        replaceScope([...presets, next], next.id); setEditingGeneralId(''); setExpandedBlock(next.blocks[0]?.id || ''); setInsertBlock('');
      }
    } else if (naming.kind === 'block') {
      if (naming.operation === 'rename') updateBlock(naming.blockId!, { name });
      else {
        const source = preset.blocks.find(block => block.id === naming.blockId);
        const block: PromptBlock = source ? { ...source, id: crypto.randomUUID(), name, enabled: source.feature?.startsWith('cot-') || source.feature?.startsWith('defense-') ? false : source.enabled } : { id: crypto.randomUUID(), name, role: 'user', enabled: true, content: '' };
        const blocks = [...preset.blocks]; blocks.splice(source ? blocks.indexOf(source) + 1 : blocks.length, 0, block);
        updatePreset({ blocks }); setExpandedBlock(block.id); setInsertBlock(block.id);
      }
    }
    setNaming(null);
  }
  const stagePositions = new Map<string, number[]>();
  preset.blocks.forEach((block, index) => {
    const stage = promptBlockStage(block.runtimeKey);
    if (stage === '逐张参考图说明') return;
    const positions = stagePositions.get(stage) ?? [];
    positions.push(index); stagePositions.set(stage, positions);
  });
  const positionsFor = (block: PromptBlock) => stagePositions.get(promptBlockStage(block.runtimeKey)) ?? [];
  function moveBlock(id: string, target: number) {
    const index = preset.blocks.findIndex(block => block.id === id);
    if (index < 0 || !positionsFor(preset.blocks[index]).includes(target) || index === target) return;
    const blocks = [...preset.blocks]; const [block] = blocks.splice(index, 1); blocks.splice(target, 0, { ...block, taskPosition: undefined, ...(block.slot ? { groupTaskRules: true as const } : {}) }); updatePreset({ blocks }); setExpandedBlock(id);
  }
  function placeTaskSlot(position: string) {
    const blocks = preset.blocks.filter(block => block !== dedicatedSlot);
    if (position !== 'default') {
      const slot: PromptBlock = dedicatedSlot ?? { id: crypto.randomUUID(), name: promptTaskLabels[generalPreviewTask] + '插槽', role: 'system', enabled: true, content: '', slot: generalPreviewTask };
      const index = position === 'first' ? 0 : blocks.findIndex(block => block.id === position.slice(6)) + 1;
      blocks.splice(index, 0, slot);
    }
    updatePreset({ blocks });
  }
  function insertVariable(key: string) {
    if (!targetBlock || targetBlock.slot) return;
    const textarea = textareas.current.get(targetBlock.id);
    const start = textarea?.selectionStart ?? targetBlock.content.length; const end = textarea?.selectionEnd ?? start;
    const token = `{{${key}}}`;
    updateBlock(targetBlock.id, { content: targetBlock.content.slice(0, start) + token + targetBlock.content.slice(end) });
    setExpandedBlock(targetBlock.id);
    requestAnimationFrame(() => { const field = textareas.current.get(targetBlock.id); field?.focus(); field?.setSelectionRange(start + token.length, start + token.length); });
  }
  function renameVariable(index: number, key: string) {
    const entries = Object.entries(preset.variables || {});
    if (entries.some(([name], i) => i !== index && name === key)) { setActionError(`自定义变量“${key}”已存在，请使用不同的名称。`); return; }
    entries[index] = [key, entries[index][1]]; updatePreset({ variables: Object.fromEntries(entries) });
  }
  function addVariable() {
    const existing = new Set(variables.map(variable => variable.key)); let key = 'custom_variable'; let index = 2;
    while (existing.has(key)) key = `custom_variable_${index++}`;
    updatePreset({ variables: { ...preset.variables, [key]: '' } });
  }
  function setSample(key: string, value: string) {
    if (previewTask === 'image' && key === 'imageSystemPrompt') setImageSystemSample(value);
    else setSamples(current => ({ ...current, [previewTask]: { ...current[previewTask], [key]: value } }));
  }
  function setBlockMode(block: PromptBlock, mode: Mode, checked: boolean) {
    const selected = checked ? [...(block.modes || []), mode] : (block.modes || []).filter(value => value !== mode);
    if (!selected.length) { setActionError('至少选择一种写作模式；也可以勾选“所有写作模式”。'); return; }
    updateBlock(block.id, { modes: selected });
  }
  function exportPreset(all = false) {
    const content = all ? exportPromptTemplates(templates) : exportPromptPreset(templates, task, preset.id);
    const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: 'application/json;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${all ? '全部提示词' : preset.name.replace(/[\\/:*?"<>|]/g, '_') || '提示词预设'}.json`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setFeedback(all ? '已导出全部通用预设、任务提示词与当前选择。' : '已导出当前预设及其搭配的通用预设。');
  }
  function importPreset(text: string) {
    try {
      if (disabledRef.current) return;
      const latestTemplates = currentSettings.current.promptTemplates || defaultPromptTemplates();
      const imported = preparePromptImport(text, latestTemplates);
      if (projectScope && imported.kind === 'preset' && imported.task === 'authorStyle') throw new Error('请在全局设置中导入作者文风分析预设。');
      setActionError(''); setFeedback('');
      if (imported.kind === 'collection') { setCollectionImport(imported.templates); return; }
      setNaming({ kind: 'import', operation: 'import', name: promptPresetList(imported.templates, imported.task).find(value => value.id === imported.presetId)!.name, imported });
    } catch (error) { setActionError(`导入失败：${(error as Error).message}`); }
  }
  async function readFile(file?: File) {
    if (!file) return;
    try { if (file.size > PROMPT_TRANSFER_BYTE_LIMIT) throw new Error(`文件过大，最多 ${PROMPT_TRANSFER_BYTE_LIMIT} 字节。`); importPreset(await file.text()); }
    catch (error) { setActionError(`导入失败：${(error as Error).message}`); }
  }

  const scopeDefaults = promptPresetList(defaultPromptTemplates(), task);
  const resetDefaultId = resetTarget?.presetId === preset.id && scopeDefaults.some(value => value.id === resetTarget.defaultId) ? resetTarget.defaultId : scopeDefaults.find(value => value.id === preset.id)?.id ?? (task === 'general' ? scopeDefaults.find(value => value.textFilter === preset.textFilter)?.id : undefined) ?? scopeDefaults[0].id;
  const matchesSearch = (block: PromptBlock) => !blockSearch.trim() || block.id === insertBlock || (block.name + block.content + (block.runtimeKey ? runtimeRules[block.runtimeKey].condition : '')).includes(blockSearch.trim());
  const body = <div className="prompt-templates-body form-stack">
    <p className="hint">章节架构、正文写作与 CG 匹配可分别编辑提示词。正文、提取、压缩和生图的 v5 预设搭配“通用综合 v3 · 清晰分区”。可为每个任务另选通用预设，修改后点击“保存设置”生效。</p>
      <div className="prompt-task-tabs" role="tablist" aria-label="提示词任务">{promptScopes.filter(value => !projectScope || value !== 'authorStyle').map(value => <button type="button" key={value} role="tab" aria-selected={task === value} className={task === value ? 'active' : ''} disabled={disabled} onClick={() => selectTask(value)}>{promptScopeLabels[value]}</button>)}</div>
      <div className="row wrap" aria-label="提示词导入导出">
        <button type="button" className="button secondary small" disabled={disabled} onClick={() => fileInput.current?.click()}><Upload size={14} />导入预设或任务提示词</button>
        <button type="button" className="button secondary small" disabled={disabled || !!validationError} onClick={() => exportPreset()}><Download size={14} />导出当前提示词预设</button>
        <button type="button" className="button secondary small" disabled={disabled || !!validationError} onClick={() => exportPreset(true)}><Download size={14} />导出全部提示词</button>
        <input type="file" hidden ref={fileInput} accept=".json,application/json" aria-label="导入提示词预设文件" disabled={disabled} onChange={event => { void readFile(event.target.files?.[0]); event.target.value = ''; }} />
      </div>
      <section className="prompt-preset-editor form-stack" aria-label={`${promptScopeLabels[task]}提示词预设`}>
        <div className="prompt-preset-heading"><label>当前预设<select aria-label="当前提示词预设" disabled={disabled} value={preset.id} onChange={event => { replaceScope(presets, event.target.value); setEditingGeneralId(''); setInsertBlock(''); setExpandedBlock(''); }}>{presets.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select></label><div className="row wrap"><button type="button" className="button secondary small" disabled={disabled} onClick={() => addPreset()}><Plus size={14} />新建预设</button><button type="button" className="button secondary small" disabled={disabled} onClick={() => addPreset(true)}><Copy size={14} />复制预设</button><button type="button" className="button secondary small" disabled={disabled} onClick={() => setNaming({ kind: 'preset', operation: 'rename', name: preset.name })}><Pencil size={14} />重命名预设</button><button type="button" className="icon-button danger-text" aria-label="删除当前提示词预设" title="删除当前预设（保留至少一个；被任务引用的通用预设须先解除引用）" disabled={disabled || presets.length <= 1 || task === 'general' && promptTasks.some(value => templates.presets[value].some(entry => entry.generalPresetId === preset.id))} onClick={() => { const remaining = presets.filter(value => value.id !== preset.id); replaceScope(remaining, remaining[0].id); }}><Trash2 size={15} /></button></div></div>
        {task === 'general' && storedPreset.id !== selectedPreset.id && <p className="hint">正在编辑任务绑定的“{storedPreset.name}”。当前通用预设为“{selectedPreset.name}”。</p>}
        <label>预设名称<input aria-label="提示词预设名称" maxLength={100} value={preset.name} disabled={disabled} onChange={event => updatePreset({ name: event.target.value })} /></label>
        {task === 'general' && <label>辅助标签处理<select aria-label="辅助标签处理" disabled={disabled} value={preset.textFilter ?? 'off'} onChange={event => updatePreset({ textFilter: event.target.value === 'off' ? undefined : event.target.value as PromptTextFilter })}><option value="dramatron">清理 Dramatron 思考、包装与尾段标签</option><option value="v08">清理 v0.8 思考与 draft 启动占位</option><option value="reborn">清理 Reborn 旧包装与起始状态行</option><option value="tavern">原版适配：分离思考、终端、摘要与选项</option><option value="off">保留全部输出文本</option></select><span className="hint">{preset.textFilter ? '辅助思考转入作者侧“预设思考”，完整返回保留在响应诊断中；JSON 字符串内的原文保留。' : '不处理正文中的辅助标签。原生思考与工具调用仍按接口字段单独保存。'}</span></label>}
        {task === 'general' && <div><label className="checkbox"><input type="checkbox" aria-label="工具防截断" disabled={disabled} checked={preset.toolTransport ?? false} onChange={event => updatePreset({ toolTransport: event.target.checked })} />工具防截断</label><p className="hint">通过工具参数提交完整结果；正文保留检索、插画及 RPG，资料的原生工具／Schema 模式沿用自身约定。不能突破模型长度上限，不自动重试。</p></div>}
        {task === 'general' && preset.toolTransport && <label>结果工具方式<select aria-label="结果工具方式" disabled={disabled} value={preset.responseCarrier ? preset.responseCarrier.archive ? 'archive' : 'native' : 'layered'} onChange={event => updatePreset({ responseCarrier: event.target.value === 'layered' ? undefined : { name: preset.responseCarrier?.name ?? 'emit_complete_text', field: preset.responseCarrier?.field ?? 'content', ...(event.target.value === 'archive' ? { archive: true } : {}) } })}><option value="layered">分层工具（兼容旧预设）</option><option value="native">原生结果工具（与查询工具并列）</option><option value="archive">归档结果工具（完整任务放入工具说明）</option></select>{preset.responseCarrier && <span className="hint">{preset.responseCarrier.name}（{preset.responseCarrier.field}）</span>}</label>}
        {task === 'general' && <label>消息编排方式<select aria-label="消息编排方式" disabled={disabled} value={preset.messageTransform ?? 'native'} onChange={event => updatePreset({ messageTransform: event.target.value === 'reborn' ? 'reborn' : undefined })}><option value="native">保持消息角色与顺序</option><option value="reborn">Reborn 原版伪对话重排</option></select><span className="hint">重排后的真实消息会显示在最终发送预览中；资料原生工具／Schema 优先使用任务原消息。</span></label>}
        {task !== 'general' && <label>搭配通用预设<select aria-label="搭配通用预设" disabled={disabled} value={preset.useGeneral === false ? 'off' : preset.generalPresetId ?? 'follow'} onChange={event => updatePreset({ useGeneral: event.target.value !== 'off', generalPresetId: ['off', 'follow'].includes(event.target.value) ? undefined : event.target.value })}><option value="follow">跟随当前通用预设</option><option value="off">独立使用任务提示词</option>{promptPresetList(templates, 'general').map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select></label>}
        {task === 'writing' && <label>正文输出通道<select aria-label="正文输出通道" disabled={disabled} value={preset.writingOutputMode ?? 'follow'} onChange={event => updatePreset({ writingOutputMode: event.target.value === 'follow' ? undefined : event.target.value as 'text' | 'tool' })}><option value="follow">跟随通用预设（未启用时为普通文本）</option><option value="text">普通文本</option><option value="tool">工具通道 · 正文与工具调用分层提交</option></select><span className="hint">显式选择优先于通用预设。RPG 询问通过内层工具执行，真实结果从外层返回。此模式跳过防空回尾段；空回或无效工具参数会保留响应并报错，不重发请求。</span></label>}
        <label>{task === 'general' ? '恢复默认框架' : '恢复默认版本'}<select aria-label={task === 'general' ? '恢复默认框架' : '恢复默认版本'} disabled={disabled} value={resetDefaultId} onChange={event => setResetTarget({ presetId: preset.id, defaultId: event.target.value })}>{scopeDefaults.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select><span className="hint">点击下方“恢复默认提示词”后替换当前内容，名称保留，保存后生效。</span></label>
        <div className="row wrap between"><span className="hint">{preset.blocks.length} 个块 · {preset.blocks.filter(block => block.enabled).length} 个启用。拖动手柄或使用上下箭头调整顺序。</span><button type="button" className="text-button" disabled={disabled} onClick={() => { const defaults = scopeDefaults.find(value => value.id === resetDefaultId)!; const reset = clonePreset(defaults, preset.name); updatePreset({ blocks: reset.blocks, taskOrder: reset.taskOrder, variables: reset.variables, useGeneral: reset.useGeneral, generalPresetId: reset.generalPresetId, writingOutputMode: reset.writingOutputMode, toolTransport: reset.toolTransport, textFilter: reset.textFilter, responseCarrier: reset.responseCarrier, messageTransform: reset.messageTransform }); setFeedback('当前预设已恢复默认内容；保存后生效。'); }}><RotateCcw size={13} />恢复默认提示词</button></div>
        {task !== 'general' && preset.useGeneral !== false && <button type="button" className="text-button align-start" onClick={() => { setGeneralPreviewTask(task); selectTask('general'); setEditingGeneralId(framework.id); }}>编辑搭配的通用预设 · {framework.name}</button>}
        {task === 'general' && <div className="form-grid"><label>预览搭配的任务<select aria-label="预览搭配的任务" value={generalPreviewTask} onChange={event => setGeneralPreviewTask(event.target.value as PromptTask)}>{promptTasks.filter(value => !projectScope || value !== 'authorStyle').map(value => <option key={value} value={value}>{promptTaskLabels[value]}</option>)}</select></label><label>任务插槽位置<select aria-label="任务插槽位置" disabled={disabled} value={dedicatedSlot ? preceding ? 'after:' + preceding.id : 'first' : 'default'} onChange={event => placeTaskSlot(event.target.value)}>
          <option value="default">跟随默认任务插槽</option><option value="first">框架开头</option>{preset.blocks.filter(frameworkText).map(block => <option key={block.id} value={'after:' + block.id}>{block.name}之后</option>)}
        </select></label></div>}
        {task === 'general' && (previewPreset.useGeneral === false || actualFramework.id !== storedPreset.id) && <p className="hint">当前预览将“{previewPreset.name}”放入此框架。该任务实际{previewPreset.useGeneral === false ? '独立使用' : '绑定“' + actualFramework.name + '”'}。</p>}
        <label>查找提示词块<input type="search" value={blockSearch} onChange={event => { setBlockSearch(event.target.value); setInsertBlock(''); }} placeholder="输入块名称或内容" /></label>
        <div className="prompt-block-list">{preset.blocks.map((block, index) => matchesSearch(block) && <details key={`${preset.id}-${block.id}`} className={`prompt-block ${block.enabled ? '' : 'is-disabled'}`} data-testid="prompt-block" data-block-id={block.id} data-runtime-key={block.runtimeKey} open={index === 0 || expandedBlock === block.id} onDragOver={event => { if (draggedBlock) event.preventDefault(); }} onDrop={event => { event.preventDefault(); if (draggedBlock && !disabled) moveBlock(draggedBlock, index); setDraggedBlock(''); }}>
          <summary><span className="prompt-block-handle" draggable={!disabled && positionsFor(block).length > 1} title="拖动调整顺序" onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', block.id); setDraggedBlock(block.id); }} onDragEnd={() => setDraggedBlock('')}><GripVertical size={15} /></span><span className="prompt-block-number">{String(index + 1).padStart(2, '0')}</span><strong>{block.name || '未命名块'}</strong><span className="prompt-block-badge">{block.slot ? '任务插槽' : block.taskPosition !== undefined ? block.taskPosition === 80 ? '任务块末尾' : `任务内 · 第 ${block.taskPosition + 1} 位` : block.runtimeKey ? promptBlockStage(block.runtimeKey) : roleLabels[block.role]}</span>{!block.enabled && <span className="hint">已停用</span>}{task === 'writing' && !!block.modes?.length && <small>{block.modes.map(mode => modeLabels[mode]).join('、')}</small>}</summary>
          <div className="prompt-block-body form-stack" onFocusCapture={() => setInsertBlock(block.id)}>
            <div className="row wrap between"><label className="checkbox"><input type="checkbox" aria-label={`启用提示词块 ${index + 1}`} checked={block.enabled} disabled={disabled || !!block.slot} onChange={event => updateBlock(block.id, { enabled: event.target.checked })} />启用此块</label><div className="row"><button type="button" className="icon-button" aria-label={`上移提示词块 ${index + 1}`} title="上移" disabled={disabled || !positionsFor(block).some(i => i < index)} onClick={() => moveBlock(block.id, positionsFor(block).filter(i => i < index).at(-1)!)}><ArrowUp size={15} /></button><button type="button" className="icon-button" aria-label={`下移提示词块 ${index + 1}`} title="下移" disabled={disabled || !positionsFor(block).some(i => i > index)} onClick={() => moveBlock(block.id, positionsFor(block).find(i => i > index)!)}><ArrowDown size={15} /></button><button type="button" className="icon-button" aria-label={`复制提示词块 ${index + 1}`} title="复制此块" disabled={disabled || !!block.slot || !!block.runtimeKey} onClick={() => setNaming({ kind: 'block', operation: 'copy', blockId: block.id, name: `${block.name}（副本）`.slice(0, 100) })}><Copy size={15} /></button><button type="button" className="icon-button" aria-label={`重命名提示词块 ${index + 1}`} title="重命名此块" disabled={disabled} onClick={() => setNaming({ kind: 'block', operation: 'rename', blockId: block.id, name: block.name })}><Pencil size={15} /></button><button type="button" className="icon-button danger-text" aria-label={`删除提示词块 ${index + 1}`} title="删除此块" disabled={disabled || block.slot === 'task' || !!block.runtimeKey || preset.blocks.length <= 1} onClick={() => updatePreset({ blocks: preset.blocks.filter(value => value.id !== block.id) })}><Trash2 size={15} /></button></div></div>
            <div className="form-grid"><label>块名称<input aria-label={`提示词块 ${index + 1} 名称`} maxLength={100} value={block.name} disabled={disabled} onChange={event => updateBlock(block.id, { name: event.target.value })} /></label><label>消息角色{block.slot ? <input aria-label={`提示词块 ${index + 1} 角色`} value="保留任务各块角色" readOnly disabled /> : <select aria-label={`提示词块 ${index + 1} 角色`} value={block.role} disabled={disabled || isTurnTemplate(block.runtimeKey) || isImageDeliveryRule(block.runtimeKey)} onChange={event => updateBlock(block.id, { role: event.target.value as PromptBlock['role'] })}>{Object.entries(roleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}</label></div>
            {(task === 'writing' || task === 'architecture') && <fieldset className="prompt-block-modes"><legend>适用写作模式</legend><label className="checkbox"><input type="checkbox" aria-label={`提示词块 ${index + 1} 所有写作模式`} checked={!block.modes?.length} disabled={disabled} onChange={event => updateBlock(block.id, { modes: event.target.checked ? undefined : ['original'] })} />所有写作模式</label>{modes.map(mode => <label className="checkbox" key={mode}><input type="checkbox" aria-label={`提示词块 ${index + 1} 适用于 ${modeLabels[mode]}`} checked={!block.modes?.length || block.modes.includes(mode)} disabled={disabled || !block.modes?.length} onChange={event => setBlockMode(block, mode, event.target.checked)} />{modeLabels[mode]}</label>)}</fieldset>}
            {!block.slot && !block.runtimeKey && <label>块用途<select aria-label={`提示词块 ${index + 1} 用途`} disabled={disabled} value={block.feature ?? 'normal'} onChange={event => updateBlock(block.id, { feature: event.target.value === 'normal' ? undefined : event.target.value as PromptFeature })}><option value="normal">普通提示词块</option>{Object.entries(featureLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
            {task === 'general' && !block.slot && !block.runtimeKey && <label>适用任务<select aria-label={`提示词块 ${index + 1} 适用任务`} disabled={disabled} value={block.tasks?.length === 1 ? block.tasks[0] : 'all'} onChange={event => updateBlock(block.id, { tasks: event.target.value === 'all' ? undefined : [event.target.value as PromptTask] })}><option value="all">全部任务</option>{promptTasks.filter(value => !projectScope || value !== 'authorStyle').map(value => <option key={value} value={value}>{promptTaskLabels[value]}</option>)}</select></label>}
            {(task === 'general' || block.runtimeKey) && positionsFor(block).length > 1 && <label>排列位置<select aria-label={`排列位置 · ${block.name}`} disabled={disabled} value={index} onChange={event => moveBlock(block.id, Number(event.target.value))}>{positionsFor(block).map(i => <option key={preset.blocks[i].id} value={i}>{i + 1}. {preset.blocks[i].name}</option>)}</select></label>}
            {taskEntries.find(entry => entry.block === block)?.legacy && <p className="hint">此规则沿用旧通用预设“{framework.name}”。在这里修改后由当前任务预设保存。</p>}
            {block.runtimeKey && <p className="hint">{runtimeRules[block.runtimeKey].scope === 'all' ? '全部任务' : runtimeRules[block.runtimeKey].scope === 'json' ? 'JSON 任务' : promptTaskLabels[runtimeRules[block.runtimeKey].scope as PromptTask]}{runtimeRules[block.runtimeKey].condition && ' · ' + runtimeRules[block.runtimeKey].condition}。{promptBlockStage(block.runtimeKey) === '逐张参考图说明' ? '可修改或停用。' : isTurnTemplate(block.runtimeKey) ? '在对应回合发送，同一回合的提醒按排列位置发送。' : '可修改、移动或停用。'}</p>}
            {block.feature === 'snow' && <p className="hint">原作者说明：请把附带示例换成自己的普通长文本，至少 7000 token；不要使用成人内容或广泛复用的片段。此块不展开变量，按原文发送并计入上下文长度，不会自动裁剪。</p>}
            {block.feature?.startsWith('cot-') && <p className="hint">三段与单段互斥；三段为原预设默认，单段为格式稳定的替代。默认仅用于正文写作。</p>}
            {block.feature?.startsWith('defense-') && <p className="hint">普通与牢大是互斥替代，原预设默认均关闭。工具通道、工具提交或原生 JSON Schema 模式会跳过这些尾段，最终预览显示实际生效内容。</p>}
            {block.slot ? <div className="form-stack"><p className="hint">任务块按各自的角色和顺序插入此处。</p><button type="button" className="text-button align-start" onClick={() => selectTask(block.slot && block.slot !== 'task' ? block.slot : generalPreviewTask)}>编辑任务插槽内容 · {promptTaskLabels[block.slot !== 'task' ? block.slot : generalPreviewTask]}</button></div> : <label>提示词内容<textarea ref={element => { if (element) textareas.current.set(block.id, element); else textareas.current.delete(block.id); }} aria-label={`提示词块 ${index + 1} 内容`} rows={Math.min(14, Math.max(4, block.content.split('\n').length))} className="prompt-content-input" value={block.content} disabled={disabled} onChange={event => updateBlock(block.id, { content: event.target.value })} placeholder="输入任务要求，使用下方变量按钮插入本次任务的素材。" spellCheck={false} /></label>}
          </div>
        </details>)}</div>
        {blockSearch && !preset.blocks.some(matchesSearch) && <p className="hint">没有找到匹配的提示词块。</p>}
        <button type="button" className="button secondary small align-start" disabled={disabled} onClick={() => setNaming({ kind: 'block', operation: 'create', name: `提示词块 ${preset.blocks.length + 1}` })}><Plus size={14} />添加提示词块</button>
        <details className="prompt-inner-fold"><summary>可用变量与自定义变量</summary><div className="form-stack">
          <p className="hint">变量只替换一次，素材中出现的 {'{{文字}}'} 会保留原样。先选择插入位置，再点击变量；使用过的变量名称需要在重命名后同步修改。</p>
          <label>变量插入位置<select aria-label="变量插入位置" disabled={disabled} value={targetBlock?.id || ''} onChange={event => setInsertBlock(event.target.value)}>{preset.blocks.map((block, index) => <option key={block.id} value={block.id}>{index + 1}. {block.name || '未命名块'}</option>)}</select></label>
          <div className="prompt-variable-list">{variables.map(variable => <button type="button" className="prompt-variable-button" key={variable.key} disabled={disabled || !targetBlock || !!targetBlock.slot} aria-label={`插入变量 ${variable.key}`} title={variable.label} onClick={() => insertVariable(variable.key)}><code>{`{{${variable.key}}}`}</code><span>{variable.label}</span></button>)}</div>
          <div className="row wrap between"><h4>自定义变量</h4><button type="button" className="text-button" disabled={disabled} onClick={addVariable}><Plus size={13} />添加自定义变量</button></div>
          <p className="hint">变量名使用英文字母、数字和下划线，以英文字母开头；不能覆盖内置变量。变量值可写风格规则或常用要求，属于当前预设。</p>
          {Object.entries(preset.variables || {}).map(([key, value], index) => <div className="prompt-custom-variable" key={index}><label>变量名<input aria-label={`自定义变量 ${index + 1} 名称`} value={key} disabled={disabled} onChange={event => renameVariable(index, event.target.value)} spellCheck={false} /></label><label>变量值<textarea aria-label={`自定义变量 ${index + 1} 值`} rows={2} value={value} disabled={disabled} onChange={event => updatePreset({ variables: { ...preset.variables, [key]: event.target.value } })} /></label><button type="button" className="icon-button danger-text" aria-label={`删除自定义变量 ${index + 1}`} disabled={disabled} onClick={() => updatePreset({ variables: Object.fromEntries(Object.entries(preset.variables || {}).filter(([name]) => name !== key)) })}><Trash2 size={15} /></button></div>)}
        </div></details>
        <details className="prompt-inner-fold" open><summary>最终发送预览 · 使用示例素材</summary><div className="form-stack">
          <p className="hint">当前使用{projectScope && !inherited ? '本作品覆盖的提示词' : '全局提示词'}。每段文字上方显示来源预设和块名。示例按所选接口的实际消息顺序展示。RPG 展示新章首轮，后续真实问答及工具返回可在每轮请求诊断中查看。</p>
          <div className="form-grid"><label>预览接口协议<select aria-label="预览接口协议" value={protocolOverride} onChange={event => setProtocolOverride(event.target.value as ProviderProtocol | '')}><option value="">跟随任务模型（{protocolLabels[settings.providers.find(provider => provider.id === providerId)?.protocol || 'openai-chat']}）</option>{Object.entries(protocolLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label></div>
          {previewTask === 'architecture' && <label>预览自动插画<select value={illustrationPreview} onChange={event => setIllustrationPreview(event.target.value)}><option value="settings">跟随当前生图设置</option><option value="portrait">只启用人物立绘</option><option value="cg">只启用场景 CG</option><option value="both">立绘和 CG 都启用</option><option value="off">关闭自动插画</option></select></label>}
          {previewTask === 'image' && <div className="form-grid"><label>最终画面描述的来源<select value={pictureSource} onChange={event => setPictureSource(event.target.value)}><option value="optimizer">生图提示词优化模型</option><option value="writing">章节架构直接生成 CG</option></select></label><label>示例画面描述<textarea maxLength={20000} value={pictureSample} onChange={event => setPictureSample(event.target.value)} /></label></div>}
          {previewTask === 'authorStyle' && <label>文笔分析阶段<select value={stylePhase} onChange={event => setStylePhase(event.target.value as typeof stylePhase)}><option value="fragment">分段提炼</option><option value="merge">合并档案</option></select></label>}
          {previewRpg && <fieldset className="form-stack"><legend>RPG 示例资料</legend><label>角色来源<select aria-label="示例 RPG 角色来源" value={rpgSample.character.kind} onChange={event => setRpgSample(value => ({ ...value, character: { ...value.character, kind: event.target.value as 'original' | 'existing' } }))}><option value="original">原创角色</option><option value="existing">已有角色</option></select></label><label>角色姓名<input aria-label="示例 RPG 角色姓名" value={rpgSample.character.name} onChange={event => setRpgSample(value => ({ ...value, character: { ...value.character, name: event.target.value } }))} /></label><label>角色设定<textarea aria-label="示例 RPG 角色设定" value={rpgSample.character.description} onChange={event => setRpgSample(value => ({ ...value, character: { ...value.character, description: event.target.value } }))} /></label><label>入场要求<textarea aria-label="示例 RPG 入场要求" value={rpgSample.entryInstruction} onChange={event => setRpgSample(value => ({ ...value, entryInstruction: event.target.value }))} /></label><label>上一章已确认的行动（无则留空）<textarea aria-label="示例 RPG 章末行动" value={chapterAnswer} onChange={event => setChapterAnswer(event.target.value)} /></label></fieldset>}
          <details className="prompt-example-values"><summary>编辑示例变量</summary><div className="form-stack">{promptVariables[previewTask].map(variable => <label key={variable.key}>{variable.label} <code>{`{{${variable.key}}}`}</code>{variable.key === 'mode' ? <select aria-label={`示例变量 ${variable.key}`} value={samples[previewTask][variable.key]} onChange={event => setSample(variable.key, event.target.value)}>{modes.map(mode => <option key={mode} value={mode}>{modeLabels[mode]}</option>)}</select> : <textarea aria-label={`示例变量 ${variable.key}`} rows={2} placeholder={variable.key === 'maxChapters' ? String(taskSettings.architecture.maxChapters) : undefined} value={previewTask === 'image' && variable.key === 'imageSystemPrompt' ? previewVariables.imageSystemPrompt : samples[previewTask][variable.key]} onChange={event => setSample(variable.key, event.target.value)} />}</label>)}</div></details>
          {previewError ? <Notice error={previewError} /> : !preview ? <p className="hint" role="status">正在编排完整预览…</p> : <>
            <div className="prompt-preview-messages" aria-label="提示词编译预览">{preview.messages.map((message, index) => <section className="prompt-preview-message" key={index} data-role={message.role}><span>{index + 1}. {roleLabels[message.role]}</span><SourceText text={message.content} spans={preview.sources.messages[index]} origins={preview.sources.origins} /></section>)}</div>
            {preview.imagePrompt !== undefined && <details className="prompt-example-values" open><summary>发给图片模型的最终提示词 · 示例画面和一张人物参考图</summary><div aria-label="最终生图提示词预览">{preview.imagePrompt ? <SourceText text={preview.imagePrompt} spans={preview.sources.imagePrompt!} origins={preview.sources.origins} /> : '（空）'}</div></details>}
            <details className="prompt-example-values"><summary>发送的工具定义（{preview.tools.length}）</summary><div className="prompt-preview-messages" aria-label="提示词工具定义">{preview.tools.length ? preview.tools.map((tool, index) => <section className="prompt-preview-message" key={tool.name}><span>{tool.name}</span><SourceText text={tool.description} spans={preview.sources.tools[index].description} origins={preview.sources.origins} /><SourceText text={JSON.stringify(tool.parameters, null, 2)} spans={preview.sources.tools[index].parameters} origins={preview.sources.origins} /></section>) : <p className="hint">本任务不发送工具。</p>}</div></details>
            <details className="prompt-example-values"><summary>完整请求结构 · 示例模型与参数</summary><pre className="prompt-request-body" aria-label="完整提示词请求">{JSON.stringify(JSON.parse(preview.body), null, 2)}</pre></details>
          </>}
          <p className="hint">Chat / Responses 按消息顺序展示；Claude / Gemini 将系统块合并到系统区。提取和压缩继续校验输出结构与证据。预览使用示例模型及参数，实际模型、生成参数与素材以当次请求诊断为准。</p>
        </div></details>
        <details className="prompt-inner-fold"><summary>导入与导出预设 JSON</summary><div className="form-stack">
          <p className="hint">顶部可导入或导出通用预设和各类任务提示词，也可备份整套提示词；这里可粘贴相同 JSON。单项导入只新增副本，并选择新增项；其他任务的选择保留。任务导出包含搭配的通用预设。整套导入会先确认替换当前提示词编辑。文件不包含供应商连接或 API 密钥，兼容旧版任务预设。</p>
          <label>或粘贴预设 JSON<textarea aria-label="导入提示词预设 JSON" className="prompt-content-input" rows={5} value={importText} disabled={disabled} onChange={event => setImportText(event.target.value)} spellCheck={false} /></label><button type="button" className="button secondary small align-start" disabled={disabled || !importText.trim()} onClick={() => importPreset(importText)}>从 JSON 新增预设</button>
        </div></details>
      </section>
      {validationError && <Notice error={`提示词暂不能保存：${validationError}`} />}{actionError && <Notice error={actionError} />}{feedback && <p className="hint" role="status">{feedback}</p>}
    </div>;
  return <>{embedded ? <section className="prompt-templates prompt-templates-embedded" data-testid="prompt-templates-panel">{body}</section> : <details className="prompt-templates" data-testid="prompt-templates-panel"><summary>任务提示词与编排 <span>消息块与预设</span></summary>{body}</details>}
    {collectionImport && createPortal(<Modal title="导入整套提示词" onClose={() => setCollectionImport(undefined)}><div className="form-stack">
      <p>将替换当前编辑中的全部通用预设、任务提示词与选择。点击“保存设置”后写入数据库；供应商连接和模型设置保持原值。</p>
      <ul>{promptScopes.map(scope => <li key={scope}>{promptScopeLabels[scope]}：{promptPresetList(collectionImport, scope).length} 个</li>)}</ul>
      <div className="row end wrap"><button type="button" className="button secondary" onClick={() => setCollectionImport(undefined)}>取消</button><button type="button" className="button primary" disabled={disabled} onClick={() => { change(collectionImport); setCollectionImport(undefined); setImportText(''); setFeedback('已应用整套提示词到当前编辑；点击“保存设置”后生效。'); }}>替换当前提示词编辑</button></div>
    </div></Modal>, document.body)}
    {naming && createPortal(<Modal title={`${({ create: '新建', copy: '复制', rename: '重命名', import: '导入' } as const)[naming.operation]}${naming.kind === 'block' ? '提示词块' : '预设'}`} onClose={() => setNaming(null)}><form className="form-stack" onSubmit={submitName}>
      <label>{naming.kind === 'block' ? '提示词名称' : '预设名称'}<input aria-label={naming.kind === 'block' ? '提示词名称' : '预设名称'} autoFocus required maxLength={100} value={naming.name} onChange={event => setNaming(value => value && ({ ...value, name: event.target.value }))} /></label>
      {naming.imported?.generalPresetId && <label>搭配的通用预设名称<input aria-label="搭配的通用预设名称" required maxLength={100} value={naming.imported.generalName || ''} onChange={event => setNaming(value => value?.imported ? { ...value, imported: { ...value.imported, generalName: event.target.value } } : value)} /></label>}
      <p className="hint">名称之后可以继续修改。确认后加入当前编辑，点击“保存设置”生效。</p>
      <div className="row end wrap"><button type="button" className="button secondary" onClick={() => setNaming(null)}>取消</button><button type="submit" className="button primary" disabled={disabled || !naming.name.trim() || !!naming.imported?.generalPresetId && !naming.imported.generalName?.trim()}>确认名称</button></div>
    </form></Modal>, document.body)}
  </>;
}
