import type { PromptBlock, PromptPreset, PromptTask } from './types.js';
import { isImageDeliveryRule, promptLayout, retainRuntimeBlocks, ruleAppliesToTask, ruleVariables, type PromptOrigin } from './prompt-runtime.js';

export const blockOrderKey = (block: PromptBlock) => block.runtimeKey ? 'rule:' + block.runtimeKey : 'block:' + block.id;

export interface LayoutBlock {
  block: PromptBlock;
  owner: PromptPreset;
  layer: 'general' | 'task';
  /** The old framework still supplies this task rule's wording and variables. */
  legacy?: PromptBlock;
  position?: number;
}

/** A framework variable can be renamed or removed without changing an inherited old task rule. */
export function legacyRuleVariables(previous: PromptPreset, next: PromptPreset): Record<string, string> | undefined {
  const bindings = { ...next.legacyRuleVariables };
  for (const block of next.blocks) {
    if (!block.runtimeKey) continue;
    for (const match of block.content.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
      const key = match[1];
      if (Object.hasOwn(bindings, key)) continue;
      if (Object.hasOwn(previous.legacyRuleVariables ?? {}, key)) bindings[key] = previous.legacyRuleVariables![key];
      else if (Object.hasOwn(previous.variables ?? {}, key) && previous.variables![key] !== next.variables?.[key]) bindings[key] = previous.variables![key];
    }
  }
  return Object.keys(bindings).length ? bindings : undefined;
}

export const ruleBindings = (entry: LayoutBlock) => entry.legacy ? { ...entry.owner.variables, ...entry.owner.legacyRuleVariables } : entry.owner.variables;

/** Store only the task's actual edits. Other frameworks and dormant legacy rules retain their own wording. */
export function editTaskBlocks(preset: PromptPreset, before: LayoutBlock[], next: PromptBlock[], inputs: ReadonlySet<string>): Partial<PromptPreset> {
  const byKey = new Map(before.map(entry => [blockOrderKey(entry.block), entry]));
  const blocks = retainRuntimeBlocks(next.filter(block => !block.runtimeKey), preset.blocks);
  const variables = { ...preset.variables };
  let editedRule = false;
  for (const block of next) {
    if (!block.runtimeKey) continue;
    const entry = byKey.get(blockOrderKey(block));
    if (entry && (entry.block === block || JSON.stringify(entry.block) === JSON.stringify(block))) continue;
    editedRule = true;
    let content = block.content;
    if (entry?.legacy) {
      // Copy only referenced framework variables. A same-named task variable can have a different value.
      const inherited = ruleBindings(entry) ?? {};
      const keyVariables = ruleVariables(block.runtimeKey);
      const imageText = isImageDeliveryRule(block.runtimeKey);
      const original = new Set(entry.block.content.match(/\{\{\s*\w+\s*\}\}/g)?.map(token => token.slice(2, -2).trim()));
      const aliases = new Map<string, string>();
      content = content.replace(/\{\{\s*(\w+)\s*\}\}/g, (token, key: string) => {
        if (!original.has(key) || !Object.hasOwn(inherited, key) || !imageText && inputs.has(key) || keyVariables.includes(key)) return token;
        const value = inherited[key];
        let name = aliases.get(key) ?? key;
        for (let suffix = 1; inputs.has(name) || Object.hasOwn(variables, name) && variables[name] !== value; suffix++) name = key.slice(0, 78) + '_framework' + suffix;
        aliases.set(key, name); variables[name] = value;
        return '{{' + name + '}}';
      });
    }
    const edited = { ...block, content, taskRule: true as const };
    const index = blocks.findIndex(item => item.runtimeKey === block.runtimeKey);
    if (index >= 0) blocks[index] = edited;
    else blocks.push(edited);
  }
  const order = next.map(blockOrderKey);
  const reordered = before.length !== next.length || before.some((entry, index) => blockOrderKey(entry.block) !== order[index]);
  return { blocks, ...(reordered || editedRule && !preset.taskOrder && !before.some(entry => entry.legacy) ? { taskOrder: order } : {}),
    ...(Object.keys(variables).length !== Object.keys(preset.variables ?? {}).length ? { variables } : {}) };
}
export function blockOrigin(entry: LayoutBlock, task: PromptTask): PromptOrigin {
  return { scope: entry.layer === 'general' || entry.legacy ? 'general' : task,
    presetId: entry.owner.id, presetName: entry.owner.name, blockId: (entry.legacy ?? entry.block).id, name: entry.block.name,
    ...(entry.legacy ? { legacy: true } : entry.block.runtimeKey && !entry.owner.blocks.some(block => block.runtimeKey === entry.block.runtimeKey && (block.taskRule || entry.owner.useGeneral === false)) ? { builtin: true } : {}) };
}

/** Resolve the same ownership and placement for the task editor, preview and real request. */
export function resolvePromptLayout(preset: PromptPreset, task: PromptTask, framework?: PromptPreset,
  active: (block: PromptBlock, taskBlock: boolean) => boolean = () => true) {
  const general = preset.useGeneral === false ? undefined : framework;
  const owned = new Set(preset.blocks.filter(block => block.taskRule).map(block => block.runtimeKey));
  const legacy = new Map(general?.blocks.filter(block => block.runtimeKey && ruleAppliesToTask(block.runtimeKey, task)).map(block => [block.runtimeKey!, block]));
  // Old standalone edits were dormant while bound, including their positions.
  const taskBlocks: LayoutBlock[] = promptLayout(preset, task, !!general).map(block => {
    const key = block.runtimeKey;
    if (!key || !general || owned.has(key)) return { block, owner: preset, layer: 'task' };
    const old = legacy.get(key);
    if (old) {
      const { taskPosition, tasks, ...fields } = old;
      return { block: { ...fields, id: block.id, enabled: old.enabled && (!tasks?.length || tasks.includes(task)) }, owner: general, layer: 'task', legacy: old };
    }
    return { block, owner: preset, layer: 'task' };
  });
  const liveTask = taskBlocks.filter(entry => active(entry.block, true));
  const sortTask = (entries: LayoutBlock[]) => {
    if (!preset.taskOrder) return entries;
    const ranks = new Map(preset.taskOrder.map((key, i) => [key, i]));
    return [...entries].sort((a, b) => (ranks.get(blockOrderKey(a.block)) ?? ranks.size) - (ranks.get(blockOrderKey(b.block)) ?? ranks.size));
  };
  if (!general) return sortTask(liveTask);
  const defaultSlot = general.blocks.find(block => block.slot === 'task' && block.enabled);
  const slot = general.blocks.find(block => block.slot === task && block.enabled) ?? defaultSlot;
  const wrap = (block: PromptBlock): LayoutBlock => ({ block, owner: general, layer: 'general' });
  const frame = general.blocks.filter(block => block.runtimeKey || (!block.slot || block === slot) && active(block, false));
  function insert(entries: LayoutBlock[], content: LayoutBlock[]) {
    // taskPosition is the former layout's index amongst active, ordinary task messages.
    const position = (entry: LayoutBlock) => entry.position ?? entry.block.taskPosition;
    const inside = entries.filter(entry => position(entry) !== undefined);
    return entries.flatMap(entry => {
      if (position(entry) !== undefined) return [];
      if (!entry.block.slot) return [entry];
      let index = 0;
      const result: LayoutBlock[] = [];
      for (const item of content) {
        if (!item.block.runtimeKey) { result.push(...inside.filter(value => position(value) === index)); index++; }
        result.push(item);
      }
      return [...result, ...inside.filter(value => position(value)! >= index)];
    });
  }
  const ordinaryFrame = frame.filter(block => !block.runtimeKey).map(wrap);
  if (!legacy.size) {
    // The original Reborn transform consumes its preset dialogue as one prefix.
    if (general.messageTransform === 'reborn' && !preset.taskOrder && slot?.slot === 'task' && !slot.groupTaskRules) {
      return [...insert(ordinaryFrame, liveTask.filter(entry => !entry.block.runtimeKey)), ...liveTask.filter(entry => entry.block.runtimeKey)];
    }
    return insert(ordinaryFrame, sortTask(liveTask));
  }

  // Preserve previously saved before/after/inside-slot positions and framework-specific variables.
  const rules = new Map(liveTask.filter(item => item.block.runtimeKey).map(item => [item.block.runtimeKey!, item]));
  const originalFrame = slot !== defaultSlot ? general.blocks.filter(block => block.runtimeKey || (!block.slot || block === defaultSlot) && active(block, false)) : frame;
  const oldFrame = originalFrame.flatMap(block => {
    if (!block.runtimeKey) return [wrap(block)];
    const entry = rules.get(block.runtimeKey);
    return entry ? [{ ...entry, position: block.taskPosition }] : [];
  });
  const oldLayout = [...insert(oldFrame, liveTask.filter(item => !item.block.runtimeKey)),
    ...liveTask.filter(item => item.block.runtimeKey && !legacy.has(item.block.runtimeKey))];
  if (!preset.taskOrder && slot?.slot === 'task' && !slot.groupTaskRules) return oldLayout;
  // Moving a task slot or arranging a task explicitly places its full group at that slot.
  return insert(ordinaryFrame, sortTask(oldLayout.filter(item => item.layer === 'task')));
}
