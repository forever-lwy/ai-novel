import type { TextModels } from '../../server/engine.js';
import type { ModelRequest } from '../../shared/types.js';

/** Supply an independent architect in tests exercising the writer and its downstream jobs. */
export function withArchitecture(models: TextModels, design?: (request: ModelRequest) => void | Promise<void>): TextModels {
  return {
    generateText: models.generateText,
    generateStructured: async (provider, request, validate) => {
      if (!request.finalTurnOnly) return models.generateStructured(provider, request, validate);
      await design?.(request);
      return { value: validate({ outline: '承接上一幕，按作者要求推进本章。', chapterKeys: [] }), inputTokens: 2, outputTokens: 1 };
    },
  };
}
