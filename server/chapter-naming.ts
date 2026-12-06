import { z } from 'zod';
import { compileTaskPrompt } from '../shared/prompt-templates.js';
import type { PromptTemplateSettings } from '../shared/types.js';

const titleSchema = z.object({
  title: z.string().trim().min(1).max(80)
    .refine(title => !/[\r\n\u0000]/.test(title), '章名不能包含换行或空字符')
    .refine(title => !/^(?:新章节|未命名章节|待命名章节)$/.test(title), '请根据本章内容填写具体章名')
    .refine(title => !/^(?:第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章回节卷部集]|chapter\s+[0-9ivxlcdm]+\b|\d+\s*[.、:：)]|#+\s)/i.test(title), '章名不能附带章节编号或 Markdown 标记'),
}).strict();

export const parseGeneratedChapterTitle = (value: unknown) => titleSchema.parse(value);

export function chapterNamingRequest(text: string, templates?: PromptTemplateSettings) {
  return compileTaskPrompt(templates, 'chapterNaming', { sourceText: JSON.stringify({ text }) });
}
