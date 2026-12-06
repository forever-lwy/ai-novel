import type { WritingAuthor } from './author-style.js';

export type Mode = 'original' | 'continuation' | 'fanfiction' | 'rewrite' | 'rpg';
export interface RpgCharacter { kind: 'original' | 'existing'; name: string; description: string; entityId?: string }
export interface RpgSetup { character: RpgCharacter; entryChapterId?: string; entryInstruction?: string }
export interface RpgSession { character: RpgCharacter; entryChapterId?: string; entryInstruction: string; nextChoice?: RpgChapterChoice }
export interface RpgChoice { id: string; question: string; options: { id: string; label: string; description?: string }[] }
export interface RpgChapterChoice extends RpgChoice { jobId: string; chapterId: string; maxWords: number; instruction: string; followingChoices?: RpgChoice[] }
export type Visibility = 'public' | 'secret';
export type KnowledgeKind = 'character' | 'faction' | 'location' | 'item' | 'ability' | 'rule' | 'event';
export interface Citation { chapterId: string; paragraph: number; quote: string }
export interface Fact { id: string; text: string; attribute?: string; temporal: 'current' | 'past' | 'future' | 'unknown'; certainty: 'fact' | 'inference' | 'conflict'; visibility: Visibility; citation?: Citation; locked?: boolean }
export interface Entity { id: string; kind: KnowledgeKind; name: string; aliases: string[]; description: string; visibility: Visibility; locked: boolean; facts: Fact[]; mergedInto?: string; isMain?: boolean; isMainSource?: 'author' | 'extraction'; nameStatus?: 'placeholder' | 'confirmed' }
export interface Relation { id: string; fromId: string; toId: string; label: string; visibility: Visibility; citation?: Citation }
export interface Foreshadow { id: string; title: string; detail: string; status: 'planned' | 'planted' | 'resolved' | 'abandoned'; plantedChapterId?: string; resolvedChapterId?: string; dueChapter?: number; revealCondition: string; relatedEntityIds: string[] }
export interface SummaryCompression { text: string; chapterIds: string[] }
/** The persisted field name remains outline; it now stores world settings and future plans only. */
export interface Outline { coarse?: string; worldview?: string; locked: string; fine: { chapter: number; title: string; goal: string }[]; summaryCompression?: SummaryCompression }
export interface Chapter { id: string; title: string; text: string; sourceId?: string; previousChapterIds?: string[]; summary: string; status: 'pending' | 'ready' | 'failed'; createdAt: string }
export type ChapterRef = Omit<Chapter, 'text'>;
export interface StoryReference { branchId: string; revisionId: string; sourceIds?: string[] }
export interface ImagePlacement { chapterId: string; selection?: { start: number; end: number }; sourceText?: string }
export interface StoryState { /** Missing in older snapshots; use the project's initial premise. An empty string deliberately clears it. */ premise?: string; writingAuthor?: WritingAuthor; chapters: ChapterRef[]; entities: Entity[]; relations: Relation[]; foreshadows: Foreshadow[]; outline: Outline; imageIds?: string[]; activeImageIds?: string[]; imagePlacements?: Record<string, ImagePlacement>; rpg?: RpgSession; sourceReference?: StoryReference }
/** Author reference material remains separate from events in the active story. */
export interface OriginalReferenceData { reference: StoryReference; state: StoryState; chapters: Chapter[]; sources: { sourceId: string; filename: string; chapters: { title: string; text: string }[] }[] }
export interface Project { id: string; title: string; premise: string; mode: Mode; createdAt: string; updatedAt: string; mainBranchId: string }
export interface Branch { id: string; projectId: string; name: string; revisionId: string; parentBranchId?: string; forkChapterId?: string; forkChapterTitle?: string; createdAt: string; deletedAt?: string }
/** Tree projection contains chapter headings only, never story materials or prose. */
export interface BranchTreeEntry extends Branch { chapters: Pick<ChapterRef, 'id' | 'title'>[] }
export interface Revision { id: string; branchId: string; parentId?: string; restoredFromRevisionId?: string; label: string; createdAt: string; chapterCount: number }
export interface BranchView { branch: Branch; state: StoryState; revisions: Revision[]; cacheVersion?: string; /** Reader materials are scoped to this chapter; the chapter directory remains complete. */ readingChapterId?: string }
export interface ChapterMaterials { branchId: string; chapterId: string; revisionId: string; entities: Entity[]; relations: Relation[]; images: StoryImage[] }
export interface Source { id: string; projectId: string; filename: string; format: 'txt' | 'epub'; chapterCount: number; createdAt: string; confirmed: boolean }
export interface SourcePreview { source: Source; chapters: { title: string; text: string }[] }
export type ProviderProtocol = 'openai-chat' | 'openai-responses' | 'gemini' | 'claude';
export const geminiThinkingLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type GeminiThinkingLevel = typeof geminiThinkingLevels[number];
export interface ModelParameters {
  maxOutputTokens: number; contextTokens: number;
  temperature?: number; topP?: number; topK?: number; presencePenalty?: number; frequencyPenalty?: number; seed?: number; stopSequences?: string[];
  timeoutMs?: number; stream?: boolean;
  openaiMaxTokensField?: 'max_tokens' | 'max_completion_tokens';
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  geminiThinking?: { mode: 'level'; level: GeminiThinkingLevel } | { mode: 'budget'; budget: number };
  geminiIncludeThoughts?: boolean;
  geminiStreamFunctionCallArguments?: boolean;
  claudeThinking?: { type: 'disabled' } | { type: 'enabled'; budgetTokens: number } | { type: 'adaptive' };
  claudeEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}
export type ModelRole = 'architecture' | 'writing' | 'planning' | 'extraction' | 'imagePlacement';
/** Missing role is accepted only when upgrading parameters shared by older settings. */
export interface ModelParameterProfile extends ModelParameters { role?: ModelRole; providerId: string; model: string }
export interface ProviderConfig extends ModelParameters {
  id: string; name: string; protocol: ProviderProtocol; baseUrl: string; model: string;
  apiKey?: string; hasKey?: boolean; clearApiKey?: boolean;
}
/** Generation fields and model are accepted only when upgrading older settings. */
export type ProviderConnection = Omit<ProviderConfig, keyof ModelParameters | 'model'> & Partial<ModelParameters> & { model?: string; hasUrlCredentials?: boolean };
export interface ProviderModel { id: string; name?: string }
export type PromptTask = 'writing' | 'extraction' | 'compression' | 'image' | 'architecture' | 'authorStyle' | 'chapterNaming' | 'chapterTitles' | 'chapterRule' | 'imagePlacement';
export type PromptScope = PromptTask | 'general';
export type WritingOutputMode = 'text' | 'tool';
export type PromptFeature = 'snow' | 'literal' | 'tavern' | 'cot-three' | 'cot-single' | 'defense-normal' | 'defense-laoda' | 'defense-v08';
export type PromptTextFilter = 'dramatron' | 'v08' | 'reborn' | 'tavern';
/** A result tool coexists with real tools; archive moves the initial text into its description. */
export interface ResponseCarrier { name: string; field: string; archive?: boolean }
export interface PromptMessage { role: 'system' | 'user' | 'assistant'; content: string; carrierPart?: 'guide' | 'description' | 'field'; tavernDialogue?: boolean; archiveInstruction?: 'delivery' | 'jsonDelivery' | 'request' }
export interface PromptBlock extends PromptMessage { id: string; name: string; enabled: boolean; modes?: Mode[]; tasks?: (PromptTask | 'planning' | 'recall')[]; feature?: PromptFeature; slot?: 'task' | PromptTask; groupTaskRules?: true; runtimeKey?: import('./prompt-runtime.js').RuntimePromptKey; taskPosition?: number; taskRule?: true }
export interface PromptPreset { id: string; name: string; blocks: PromptBlock[]; taskOrder?: string[]; variables?: Record<string, string>; legacyRuleVariables?: Record<string, string>; useGeneral?: boolean; generalPresetId?: string; writingOutputMode?: WritingOutputMode; toolTransport?: boolean; textFilter?: PromptTextFilter; responseCarrier?: ResponseCarrier; messageTransform?: 'reborn' }
export interface PromptTemplateSettings { layoutVersion?: 1; presets: Record<PromptTask, PromptPreset[]> & { planning?: PromptPreset[]; recall?: PromptPreset[] }; selected: Record<PromptTask, string> & { planning?: string; recall?: string }; general?: { presets: PromptPreset[]; selected: string; catalogVersion?: number }; taskCatalogVersions?: Partial<Record<Exclude<PromptTask, 'architecture' | 'authorStyle'>, number>>; catalogCleanupVersion?: number }
/** Frozen catalog snapshots predate the image task. */
export type LegacyPromptTemplateSettings = Omit<PromptTemplateSettings, 'presets' | 'selected'> & { presets: Record<'writing' | 'extraction' | 'compression', PromptPreset[]> & { planning?: PromptPreset[]; recall?: PromptPreset[] }; selected: Record<'writing' | 'extraction' | 'compression', string> & { planning?: string; recall?: string } };
export interface ImageSettings {
  providerId: string; model: string; protocol: 'openai-images' | 'gemini' | 'together-images'; size: string;
  quality: 'auto' | 'low' | 'medium' | 'high' | 'standard' | 'hd' | 'xhigh' | 'max'; stylePrompt: string; autoPortrait: boolean; autoCG: boolean; timeoutMs: number;
  promptProviderId?: string; promptModel?: string; promptSystemPrompt?: string; useCharacterReferences?: boolean;
  aspectRatio?: string; imageSize?: 'auto' | '512' | '1K' | '2K' | '4K'; systemInstruction?: string;
  temperature?: number; topP?: number; topK?: number; seed?: number; maxOutputTokens?: number;
  thinkingLevel?: GeminiThinkingLevel; includeThoughts?: boolean; searchGrounding?: boolean;
  outputFormat?: 'png' | 'jpeg' | 'webp'; outputCompression?: number; background?: 'auto' | 'opaque' | 'transparent'; inputFidelity?: 'low' | 'high'; moderation?: 'auto' | 'low';
  negativePrompt?: string; steps?: number; guidanceScale?: number; width?: number; height?: number; promptUpsampling?: boolean; disableSafetyChecker?: boolean;
}
export interface ImageResolvedParameters { size?: ImageSettings['size']; aspectRatio?: string; imageSize?: Exclude<ImageSettings['imageSize'], 'auto'>; width?: number; height?: number }
export type ImageGenerationParameters = ImageResolvedParameters & Partial<Omit<ImageSettings, 'providerId' | 'promptProviderId' | 'promptModel' | 'promptSystemPrompt' | 'stylePrompt' | 'autoCG' | 'autoPortrait' | 'useCharacterReferences' | 'timeoutMs'>>;
export type StoryImageKind = 'portrait' | 'entity' | 'map' | 'cg';
export type StoryImageStatus = 'queued' | 'running' | 'completed' | 'failed' | 'paused' | 'stale' | 'cancelled';
export interface StoryImage { id: string; projectId: string; branchId: string; baseRevisionId: string; kind: StoryImageKind; status: StoryImageStatus; title: string; prompt: string; entityId?: string; chapterId?: string; sourceChapterId?: string; sourceSelection?: { start: number; end: number }; sourceText?: string; sceneDescription?: string; placementStatus?: 'pending' | 'matched' | 'unmatched' | 'failed'; placementError?: string; placementSource?: 'manual' | 'automatic'; placementGroupKey?: string; selection?: { start: number; end: number }; referenceImageId?: string; selectedReferenceImageIds?: string[]; automatic: boolean; visibility: Visibility; publicMaterial?: boolean; createdAt: string; updatedAt: string; error?: string; mimeType?: 'image/png' | 'image/jpeg' | 'image/webp'; url?: string; previewUrl?: string; material?: string; storyContext?: string; writingJobId?: string; bindingStatus?: 'pending' | 'bound' | 'discarded'; portraitUpdate?: boolean; pendingEntityName?: string; dependencyImageIds?: string[]; writingPrompt?: string; writingReferenceNames?: string[]; writingParameters?: ImageResolvedParameters; promptSource?: 'writing' | 'optimizer'; instruction?: string; materialEntityIds?: string[]; materialFactIds?: string[]; materialRelationIds?: string[]; referenceImageIds?: string[]; referenceEntityIds?: string[]; referenceCharacters?: { entityId: string; imageId: string; name: string }[]; generationParameters?: ImageGenerationParameters; promptStatus?: 'pending' | 'completed'; optimizedAt?: string; active?: boolean }
export interface ImageGenerateInput { baseRevisionId: string; kind: StoryImageKind; entityId?: string; chapterId?: string; selection?: { start: number; end: number }; sceneDescription?: string; instruction?: string; referenceImageId?: string; /** Omitted: automatic selection. Empty: no additional references. Otherwise: use exactly these images in order. */ selectedReferenceImageIds?: string[] }
/** Writing tools request illustrations; they bind to saved prose and confirmed entities after extraction. */
export interface WritingImageRequest { kind: 'portrait' | 'cg'; name?: string; description: string; imageId?: string; updateExisting?: boolean; reuseImageId?: string; sourceText?: string; sceneDescription?: string; prompt?: string; referenceNames?: string[]; parameters?: ImageResolvedParameters }
export type ExtractionOutputMode = 'prompt' | 'structured' | 'tool';
export interface WritingTaskSettings { maxToolRounds?: number; recentChapterCount: number }
export interface ArchitectureTaskSettings { maxChapters: number; maxToolRounds?: number }
export interface TaskSettings {
  /** Older settings omit this group; normalizeTaskSettings supplies its defaults. */
  writing?: WritingTaskSettings;
  architecture?: ArchitectureTaskSettings;
  extraction: { outputMode?: ExtractionOutputMode; autoRetry: boolean; maxRetries: number; retryDelayMs: number };
  /** Accepted only for older settings; never used by current tasks. */
  planning?: { enabled: boolean; mode: 'separate' | 'tool' };
}
export interface Settings { providers: ProviderConnection[]; writingProviderId: string; planningProviderId: string; extractionProviderId: string; architectureProviderId?: string; imagePlacementProviderId?: string; writingModel?: string; planningModel?: string; extractionModel?: string; architectureModel?: string; imagePlacementModel?: string; modelParameters?: ModelParameterProfile[]; promptTemplates?: PromptTemplateSettings; imageSettings?: ImageSettings; taskSettings?: TaskSettings }
/** Missing groups inherit the current global settings; provider connections are always global. */
export interface ProjectModelSettings { providerId: string; model: string; modelParameters: ModelParameterProfile[]; writing?: WritingTaskSettings; architecture?: ArchitectureTaskSettings; extraction?: TaskSettings['extraction'] }
export interface ProjectSettingsOverrides { tasks?: Partial<Record<ModelRole, ProjectModelSettings>>; promptTemplates?: PromptTemplateSettings; imageSettings?: ImageSettings }
export interface ProjectSettingsRecord { revision: string; overrides: ProjectSettingsOverrides }
export interface ProjectSettingsView extends ProjectSettingsRecord { global: Settings; effective: Settings }
export type JobKind = 'import' | 'extract' | 'generate' | 'plan' | 'image-placement';
export type JobStatus = 'queued' | 'running' | 'paused' | 'failed' | 'completed' | 'cancelled' | 'stale';
export interface Job { id: string; projectId: string; branchId: string; kind: JobKind; status: JobStatus; baseRevisionId: string; progress: number; total: number; message: string; error?: string; inputTokens: number; outputTokens: number; usageEstimated?: boolean; createdAt: string; updatedAt: string; payload: Record<string, unknown>; generatedChapterId?: string; canResumeDraft?: boolean; canResumeArchitecture?: boolean; canResumeTools?: boolean; chapterStartChoiceId?: string; title?: string; purpose?: 'compress-summary'; generationInput?: Pick<GenerateInput, 'mode' | 'instruction' | 'maxWords' | 'title' | 'rpg' | 'authorId'>; pendingChoice?: RpgChoice }
export type ThinkingSource = 'native' | 'preset';
export type ModelActivityEvent = { type: 'thinking'; id: string; text: string; thinkingSource?: ThinkingSource } | { type: 'thinking_done'; id: string } | { type: 'thinking_usage'; id: string; thinkingTokens: number; afterTools: boolean } | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown> } | { type: 'tool_result'; id: string; name: string; result?: unknown; error?: string };
export interface WritingActivity { id: string; kind: 'thinking' | 'tool'; text?: string; thinkingSource?: ThinkingSource; /** Reported native thinking usage when the provider returned no public summary. */ thinkingTokens?: number; name?: string; arguments?: Record<string, unknown>; result?: unknown; status: 'running' | 'completed' | 'failed'; error?: string; /** UTF-16 offset in author-visible prose when this activity first appeared. */ proseOffset?: number }
export type WritingEvent = { type: 'snapshot'; text: string; title: string; job: Job; chapterId?: string; activities?: WritingActivity[] } | { type: 'delta'; text: string } | { type: 'activity'; activity: WritingActivity } | { type: 'status'; job: Job; chapterId?: string };
export interface GenerateInput { baseRevisionId: string; mode: Mode; instruction: string; authorId?: string | null; title?: string; branchName?: string; chapterId?: string; selection?: { start: number; end: number }; maxWords?: number; regenerate?: boolean; discardBackground?: boolean; rpg?: RpgSetup }
export interface ExtractionResult {
  summary: string;
  entities: { kind: KnowledgeKind; name: string; aliases: string[]; description: string; visibility: Visibility; isMain?: boolean; nameStatus?: 'placeholder' | 'confirmed'; facts: { text: string; attribute?: string; temporal: Fact['temporal']; certainty: Fact['certainty']; visibility: Visibility; paragraph: number; quote: string }[] }[];
  relations: { from: string; to: string; label: string; visibility: Visibility; paragraph: number; quote: string }[];
  foreshadows: { title: string; detail: string; status: Foreshadow['status']; dueChapter?: number; revealCondition: string; relatedNames: string[] }[];
}
export interface PlanningResult { coarse?: string; fine: Outline['fine']; foreshadows: ExtractionResult['foreshadows'] }
export interface ModelResult { text: string; inputTokens: number; outputTokens: number; usageEstimated?: boolean }
export interface ModelRequestSnapshot { protocol: ProviderProtocol; model: string; url: string; method: 'POST'; headers: Record<string, string>; body: string; startedAt: string; timeoutMs: number; stream: boolean;
  /** Local cursor for the completed tool rounds already present in this request body. */
  writingTurn?: { providerId: string; round: number; callCount: number; proseLength: number; extensionLoads?: Record<string, string> };
}
export interface ModelTransportDiagnostics { elapsedMs: number; responseBytes: number; responseHeaders: Record<string, string>; transport: 'http' | 'network_error' | 'timeout' | 'cancelled' | 'interrupted'; errorCode?: string; modelOutcome?: 'completed' | 'blocked' | 'truncated' | 'empty' | 'error'; finishReason?: string; promptBlockReason?: string }
export interface CapturedModelResponse { rawResponse: string; text: string; inputTokens: number; outputTokens: number; httpStatus?: number; incomplete?: boolean; request?: ModelRequestSnapshot; diagnostics?: ModelTransportDiagnostics }
export interface ModelTool { name: string; description: string; parameters: Record<string, unknown>; execute: (arguments_: Record<string, unknown>) => Promise<unknown> | unknown }
export interface ModelToolCall { id: string; name: string; arguments: unknown }
/** Wire history is preserved verbatim so tool calls and signed model content survive a user decision. */
export interface ModelToolContinuation {
  turnPrompts?: TurnPrompts;
  extensionLoads?: Record<string, string>;
  protocol: ProviderProtocol; model: string; body: Record<string, unknown>; text: string;
  inputTokens: number; outputTokens: number; round: number; callCount: number; usageEstimated?: boolean;
  writingOutputMode?: WritingOutputMode;
  textFilter?: PromptTextFilter;
  responseCarrier?: ResponseCarrier;
  messageTransform?: 'reborn';
  pending?: { data: Record<string, unknown>; calls: ModelToolCall[]; results: { call: ModelToolCall; output: string }[]; nextIndex: number };
}
/** A submission tool only returns data; it is never executed or continued. */
export interface ModelStructuredOutput { mode: 'json_schema' | 'tool'; name: string; description: string; schema: Record<string, unknown> }
/** Follow-up instructions captured with the original conversation. Empty text disables a reminder. */
export type TurnPromptKey = 'budget' | 'resume' | 'recovered';
export interface TurnPrompts { review: string; budget: string; resume: string; recovered: string; order?: TurnPromptKey[] }
export interface ModelRequest { finalTurnOnly?: boolean; extensionLoads?: Record<string, string>; system: string; prompt: string; messages?: PromptMessage[]; writingOutputMode?: WritingOutputMode; responseCarrier?: ResponseCarrier; messageTransform?: 'reborn'; presetMessageCount?: number; textFilter?: PromptTextFilter; structuredOutput?: ModelStructuredOutput; signal?: AbortSignal; maxOutputTokens?: number; maxToolRounds?: number; chapterBudget?: { targetWords: number }; onRequest?: (request: ModelRequestSnapshot) => void; onResponse?: (response: CapturedModelResponse) => void; onTextDelta?: (text: string) => void; onActivity?: (event: ModelActivityEvent) => void; tools?: ModelTool[]; continuation?: ModelToolContinuation; onContinuation?: (state: ModelToolContinuation) => void | Promise<void>;
  turnPrompts?: TurnPrompts;
  /** Compiled requests own the output instructions, including an author's choice to omit them. */
  compiledInstructions?: true;
  /** On explicit resume, the returned prose includes this saved prefix. Deltas contain only new prose. */
  resumeDraft?: string;
  recoveredToolResults?: Pick<WritingActivity, 'name' | 'arguments' | 'result' | 'error'>[];
}
export type OutputStage = 'planning' | 'compression' | 'writing' | 'chapter-title' | 'extraction' | 'image-placement' | 'architecture' | 'recall';
export interface OutputIssue { path: string; message: string; paragraph?: number; quote?: string; sourceText?: string }
export interface ModelOutputRecord extends CapturedModelResponse {
  id: string; jobId: string; projectId: string; branchId: string; baseRevisionId: string;
  stage: OutputStage; chapterId?: string; blockIndex?: number;
  createdAt: string; updatedAt: string; status: 'received' | 'invalid' | 'applied';
  editedText?: string; normalizedText?: string; adjustments?: OutputIssue[]; error?: string; issues: OutputIssue[];
}
export type ModelOutputSummary = Omit<ModelOutputRecord, 'rawResponse' | 'text' | 'editedText' | 'normalizedText' | 'adjustments' | 'issues' | 'request' | 'diagnostics'>;
export interface ModelOutputDetail { output: ModelOutputRecord; sourceParagraphs: { paragraph: number; text: string }[]; canApply: boolean; unavailableReason?: string }
export const emptyState = (): StoryState => ({ chapters: [], entities: [], relations: [], foreshadows: [], outline: { worldview: '', locked: '', fine: [] } });
