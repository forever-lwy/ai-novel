import { z } from 'zod';
import type { ArchitectureTaskSettings, TaskSettings, WritingTaskSettings } from './types.js';

type NormalizedTaskSettings = TaskSettings & { writing: WritingTaskSettings; architecture: ArchitectureTaskSettings };

export function defaultTaskSettings(): NormalizedTaskSettings {
  return {
    writing: { recentChapterCount: 3 },
    architecture: { maxChapters: 5 },
    extraction: { outputMode: 'prompt', autoRetry: false, maxRetries: 2, retryDelayMs: 5000 },
  };
}

export function normalizeTaskSettings(value?: { writing?: Partial<WritingTaskSettings>; architecture?: Partial<ArchitectureTaskSettings>; recall?: { maxChapters: number }; extraction?: Partial<TaskSettings['extraction']>; planning?: Partial<TaskSettings['planning']> }): NormalizedTaskSettings {
  const defaults = defaultTaskSettings();
  return {
    writing: { ...defaults.writing, ...value?.writing },
    architecture: { ...defaults.architecture, ...(value?.writing?.maxToolRounds !== undefined && !value.architecture ? { maxToolRounds: value.writing.maxToolRounds } : {}), ...value?.recall, ...value?.architecture },
    extraction: { ...defaults.extraction, ...value?.extraction },
  };
}

export const writingTaskSettingsSchema = z.object({
  maxToolRounds: z.number().int().min(1).max(100).optional(),
  recentChapterCount: z.number().int().min(0).max(100),
}).strict();

export const architectureTaskSettingsSchema = z.object({ maxChapters: z.number().int().min(0).max(100), maxToolRounds: z.number().int().min(1).max(100).optional() }).strict();

const taskSettingsSchema = z.object({
  writing: writingTaskSettingsSchema.optional(),
  architecture: architectureTaskSettingsSchema.optional(),
  recall: architectureTaskSettingsSchema.pick({ maxChapters: true }).optional(),
  extraction: z.object({ outputMode: z.enum(['prompt', 'structured', 'tool']).optional(), autoRetry: z.boolean(), maxRetries: z.number().int().min(0).max(10), retryDelayMs: z.number().int().min(0).max(300000) }).strict(),
  planning: z.object({ enabled: z.boolean(), mode: z.enum(['separate', 'tool']) }).strict().optional(),
}).strict();

export function parseTaskSettings(value: unknown, current?: TaskSettings): NormalizedTaskSettings {
  const parsed = taskSettingsSchema.parse(value);
  return normalizeTaskSettings({ ...parsed, writing: parsed.writing ?? current?.writing, architecture: parsed.architecture ?? current?.architecture, extraction: { ...parsed.extraction, outputMode: parsed.extraction.outputMode ?? current?.extraction.outputMode ?? 'prompt' } });
}
