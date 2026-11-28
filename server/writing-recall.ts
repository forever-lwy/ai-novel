import { z } from 'zod';
import type { RecallChapter } from './writing-context.js';

export interface RewriteSource { chapterId: string; title: string; text: string; selection?: { start: number; end: number } }
export interface WritingRecall { baseRevisionId: string; maxChapters: number; chapterKeys: string[] }

export const writingRecallSchema = z.object({ baseRevisionId: z.string(), maxChapters: z.number().int().min(0).max(100), chapterKeys: z.array(z.string()).max(100) }).strict();

export function recallCandidates(chapters: RecallChapter[], source?: RewriteSource): RecallChapter[] {
  return chapters.filter(chapter => !chapter.included && chapter.text !== source?.text);
}

export function parseRecallSelection(value: unknown, candidates: RecallChapter[], maxChapters: number): { chapterKeys: string[] } {
  const allowed = new Set(candidates.map(chapter => chapter.key));
  return z.object({ chapterKeys: z.array(z.string().min(1)).max(maxChapters) }).strict().superRefine((selection, ctx) => {
    const seen = new Set<string>();
    selection.chapterKeys.forEach((key, index) => {
      if (!allowed.has(key)) ctx.addIssue({ code: 'custom', path: ['chapterKeys', index], message: '章节不在本次捕获的原文候选中。' });
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['chapterKeys', index], message: '不能重复选择同一章节。' });
      seen.add(key);
    });
  }).parse(value);
}

export function writingReferences(source: RewriteSource | undefined, recalled: RecallChapter[]): string {
  const parts: string[] = [];
  if (source) parts.push(`# 改写目标章节完整原文\n\n标题：${source.title}\n章节标识：${source.chapterId}\n${source.selection ? `本次仅替换作者选定的片段（字符范围 ${source.selection.start}–${source.selection.end}），以下整章用于理解前后文，不扩大改写范围。` : '本次改写这篇章节；以下是完整原文，不受最近章节数量设置影响。'}\n\n${source.text}`);
  if (recalled.length) parts.push('# 写作前召回的完整原文\n\n先阅读下列完整章节再创作。当前故事以本线正文和作者要求为准；原作仅供参考，原作后续不代表本线已发生，也不强制照搬。\n\n' + recalled.map(chapter => `## ${chapter.title}\n\n来源：${chapter.collection === 'story' ? '当前故事' : '固定原作参考'}\n原文路径：${chapter.path}\n\n${chapter.text}`).join('\n\n'));
  return parts.join('\n\n');
}

export function recallCatalog(candidates: RecallChapter[]): string {
  return JSON.stringify(candidates.map(chapter => ({
    key: chapter.key, collection: chapter.collection, title: chapter.title, summary: chapter.summary || '本章尚无摘要。',
    ...(!chapter.summary ? { beginning: chapter.text.slice(0, 300) } : {}),
  })));
}
