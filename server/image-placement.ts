import { compileTaskPrompt } from '../shared/prompt-templates.js';
import { z } from 'zod';
import type { ModelRequest, PromptTemplateSettings } from '../shared/types.js';

/** Offsets stay in the saved chapter's UTF-16 coordinates, including CRLF. */
export function sceneParagraphs(text: string) {
  return [...text.matchAll(/[^\r\n]+/g)].filter(match => match[0].trim()).map((match, index) => ({ paragraph: index + 1, text: match[0], start: match.index!, end: match.index! + match[0].length }));
}

export function scenePlacementRequest(text: string, scenes: { id: string; sceneDescription: string }[], templates?: PromptTemplateSettings): ModelRequest {
  return compileTaskPrompt(templates, 'imagePlacement', { scenes: JSON.stringify(scenes), sourceText: sceneParagraphs(text).map(row => `[${row.paragraph}] ${row.text}`).join('\n') });
}

export function parseScenePlacements(value: unknown, imageIds: string[], paragraphCount: number) {
  const parsed = z.object({ placements: z.array(z.object({ imageId: z.string(), paragraph: z.number().int().min(1).max(paragraphCount).nullable() }).strict()).length(imageIds.length) }).strict().parse(value);
  const ids = new Set(parsed.placements.map(row => row.imageId));
  if (ids.size !== imageIds.length || imageIds.some(id => !ids.has(id))) throw new Error('插画定位结果的图片标识重复或不完整');
  return parsed;
}
