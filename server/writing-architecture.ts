import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModelTool, WritingActivity } from '../shared/types.js';
import type { ReferenceChapter } from './writing-context.js';

export interface RewriteSource { chapterId: string; title: string; text: string; selection?: { start: number; end: number } }

export function hasReturnedToolResult(activity: WritingActivity): boolean {
  return activity.kind === 'tool' && Boolean(activity.name) && activity.status !== 'running' && activity.result !== undefined;
}

const keys = z.array(z.string().min(1)).max(100).refine(list => new Set(list).size === list.length, '资料标识不能重复');
const planSchema = z.object({ outline: z.string().trim().min(1), chapterKeys: keys, materialIds: keys.default([]) }).strict();
export const savedArchitecture = z.object({ baseRevisionId: z.string(), turnId: z.string(), outline: z.string().min(1), chapterKeys: keys, materials: z.array(z.string()).max(100) }).strict();

export function parseArchitecture(value: unknown, candidates: ReferenceChapter[], maxChapters: number, materials: Map<string, string>) {
  const allowed = new Set(candidates.map(chapter => chapter.key));
  return planSchema.superRefine((plan, ctx) => {
    if (plan.chapterKeys.length > maxChapters || plan.chapterKeys.some(key => !allowed.has(key))) {
      ctx.addIssue({ code: 'custom', path: ['chapterKeys'], message: '指定的原文章节超出本轮目录或参考章数上限。' });
    }
    if (plan.materialIds.some(id => !materials.has(id))) {
      ctx.addIssue({ code: 'custom', path: ['materialIds'], message: '指定的资料不在本轮工具已返回的结果中。' });
    }
  }).parse(value);
}

/** Keep the exact tool material the architect selected, including excerpts and extension results. */
export function architectureResearch(tools: ModelTool[], previous: WritingActivity[]) {
  const materials = new Map<string, string>();
  const finishedActions = new Map<string, { referenceId: string; result: unknown }>();
  function reference(name: string, args: unknown, result: unknown) {
    const text = JSON.stringify({ tool: name, arguments: args, result });
    const referenceId = createHash('sha256').update(text).digest('hex').slice(0, 24);
    materials.set(referenceId, text);
    return { referenceId, result };
  }
  const returned = previous.map(activity => {
    const result = activity.result;
    if (activity.error) return { tool: activity.name, arguments: activity.arguments, error: activity.error, result };
    const wrapped = activity.id.startsWith('architecture:') && result && typeof result === 'object' && 'referenceId' in result && 'result' in result;
    const material = reference(activity.name!, activity.arguments, wrapped ? result.result : result);
    if (activity.name === 'run_extension') finishedActions.set(JSON.stringify(activity.arguments), material);
    return { tool: activity.name, arguments: activity.arguments, ...material };
  });
  return { materials, returned, tools: tools.map(tool => ({ ...tool, execute: async (args: Record<string, unknown>) => {
    const saved = tool.name === 'run_extension' && finishedActions.get(JSON.stringify(args));
    if (saved) return saved;
    const result = await tool.execute(args);
    if (result && typeof result === 'object' && 'error' in result) return result;
    return reference(tool.name, args, result);
  } })) };
}

export function writingReferences(source: RewriteSource | undefined, chapters: ReferenceChapter[]): string {
  const parts: string[] = [];
  if (source) parts.push(`# 改写目标章节完整原文\n\n标题：${source.title}\n章节标识：${source.chapterId}\n${source.selection ? `选定片段：字符范围 ${source.selection.start}–${source.selection.end}` : '选定范围：整章'}\n\n${source.text}`);
  if (chapters.length) parts.push(chapters.map(chapter => `## ${chapter.title}\n\n来源：${chapter.collection === 'story' ? '当前故事' : '固定原作参考'}\n原文路径：${chapter.path}\n\n${chapter.text}`).join('\n\n'));
  return parts.join('\n\n');
}

export function chapterCatalog(candidates: ReferenceChapter[]): string {
  return JSON.stringify(candidates.map(chapter => ({
    key: chapter.key, collection: chapter.collection, title: chapter.title, summary: chapter.summary || '本章尚无摘要。',
    ...(!chapter.summary ? { beginning: chapter.text.slice(0, 300) } : {}),
  })));
}
