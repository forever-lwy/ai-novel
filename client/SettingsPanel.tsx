import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowLeft, Plus, Trash2, KeyRound, CheckCircle2, Save, PlugZap, RefreshCw, SlidersHorizontal, ListOrdered, Image, ShieldCheck, Palette, Feather } from 'lucide-react';
import type { CapturedModelResponse, ImageSettings, ModelParameters, ModelRole, Project, ProjectSettingsOverrides, ProjectSettingsView, ProviderConnection, ProviderModel, ProviderProtocol, Settings, TaskSettings } from '../shared/types';
import { collectProjectOverrides, projectModelSettings, resolveProjectSettings } from '../shared/project-settings';
import { defaultModelParameters, getModelParameters, selectTaskModel, upsertModelParameters } from '../shared/model-settings';
import { api, post, put } from './api';
import { Brand, Notice, Spinner } from './ui';
import { ProviderParameters, parameterError } from './ProviderParameters';
import { RequestDiagnostics } from './RequestDiagnostics';
import { PromptTemplatesPanel } from './PromptTemplatesPanel';
import { validatePromptTemplates } from '../shared/prompt-templates';
import { normalizeImageSettings } from '../shared/image-settings';
import { imageModelCapabilities } from '../shared/image-capabilities';
import { normalizeTaskSettings } from '../shared/task-settings';
import { AccountSecurity } from './AccountSecurity';
import { ExtensionsPanel } from './ExtensionsPanel';
import { DataCleanupPanel } from './DataCleanupPanel';
import { AuthorLibraryPanel } from './AuthorLibrary';
import { AppearancePanel } from './AppearancePanel';

const protocols: Record<ProviderProtocol, { name: string; url: string }> = {
  'openai-chat': { name: 'OpenAI · Chat Completions', url: 'https://api.openai.com/v1' },
  'openai-responses': { name: 'OpenAI · Responses', url: 'https://api.openai.com/v1' },
  gemini: { name: 'Google · Gemini', url: 'https://generativelanguage.googleapis.com/v1beta' },
  claude: { name: 'Anthropic · Claude', url: 'https://api.anthropic.com/v1' },
};
const roles = [
  { role: 'architecture', providerKey: 'architectureProviderId', modelKey: 'architectureModel', label: '章节架构' },
  { role: 'writing', providerKey: 'writingProviderId', modelKey: 'writingModel', label: '正文写作' },
  { role: 'planning', providerKey: 'planningProviderId', modelKey: 'planningModel', label: '摘要压缩' },
  { role: 'extraction', providerKey: 'extractionProviderId', modelKey: 'extractionModel', label: '资料提取' },
  { role: 'imagePlacement', providerKey: 'imagePlacementProviderId', modelKey: 'imagePlacementModel', label: 'CG 匹配' },
] as const;
type Role = typeof roles[number];
type ModelList = { signature: string; loading: boolean; models: ProviderModel[]; error?: string };
type ModelRequest = { signature: string; controller: AbortController; timer?: ReturnType<typeof setTimeout> };
type ModelInputDraft = { settings: Settings; parameters: ModelParameters };
const connectionSignature = (provider: ProviderConnection) => JSON.stringify([provider.id, provider.protocol, provider.baseUrl, provider.apiKey || '', !!provider.clearApiKey, !!provider.hasKey]);
const sections = [
  { id: 'providers', label: '供应商连接', icon: KeyRound, description: '管理服务地址、接口协议和 API 密钥。密钥保存在服务端，作品备份不包含密钥。' },
  { id: 'models', label: '任务模型', icon: SlidersHorizontal, description: '切换下方任务，分别选择模型和设置参数。切换保留未保存的修改，点击“保存设置”后统一生效。' },
  { id: 'prompts', label: '提示词编排', icon: ListOrdered, description: '管理通用预设和各类任务提示词、调整消息顺序，并预览编排后的内容。' },
  { id: 'images', label: '生图与自动插画', icon: Image, description: '选择图片模型，设置作品画风、新人物立绘与场景 CG 的自动生成。' },
  { id: 'authors', label: '仿写作者', icon: Feather, description: '保存作者设定和参考小说。' },
  { id: 'appearance', label: '外观', icon: Palette, description: '设置当前浏览器的主题、背景、字体和正文排版，修改立即生效并自动保存。' },
  { id: 'extensions', label: '工具与技能', icon: PlugZap, description: '管理脚本、MCP 与技能，按需向模型披露。' },
  { id: 'cleanup', label: '数据清理', icon: Trash2, description: '按天数或数量保留历史版本、请求和任务，支持自动清理与手动预览。' },
  { id: 'account', label: '账号安全', icon: ShieldCheck, description: '修改登录密码，管理其他设备的登录。' },
] as const;
type SettingsSection = typeof sections[number]['id'];

function fieldError(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
  if (field.matches(':disabled') || field instanceof HTMLInputElement && field.type === 'file') return '';
  if (field.validity.badInput) return '请填写有效的数字。';
  if (field.validity.valid) return '';
  if (field.validity.valueMissing) return '请填写此项。';
  if (field.validity.typeMismatch) return '请填写有效的地址。';
  if (field.validity.rangeUnderflow) return `数值不能小于 ${field.getAttribute('min')}。`;
  if (field.validity.rangeOverflow) return `数值不能大于 ${field.getAttribute('max')}。`;
  if (field.validity.stepMismatch) return field.getAttribute('step') === '1' ? '请填写整数。' : '请填写符合精度要求的数值。';
  return '请检查此项内容。';
}

type TaskNumberProps = { label: string; min?: number; max: number; step?: number; disabled?: boolean; placeholder?: string } & (
  { optional: true; value?: number; onChange: (value: number | undefined) => void } |
  { optional?: false; value: number; onChange: (value: number) => void }
);

function TaskNumber(props: TaskNumberProps) {
  const { label, value, min = 0, max, step = 1, disabled, placeholder } = props;
  const [text, setText] = useState(String(value ?? ''));
  useEffect(() => setText(String(value ?? '')), [value]);
  return <label>{label}<input aria-label={label} type="number" required={!props.optional} min={min} max={max} step={step} disabled={disabled} value={text} placeholder={placeholder} onChange={event => {
    setText(event.target.value);
    if (event.target.value === '') { if (props.optional) props.onChange(undefined); }
    else if (event.target.validity.valid) props.onChange(Number(event.target.value));
  }} /></label>;
}

function UpstreamModelSelect({ label, model, list, onChange }: { label: string; model: string; list?: ModelList; onChange: (model: string) => void }) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const models = list?.models || [];
  const matches = query ? models.filter(value => value.id.toLowerCase().includes(query) || value.name?.toLowerCase().includes(query)) : models;
  const selected = models.find(value => value.id === model);
  const selectedOutsideSearch = selected && !matches.some(value => value.id === model);
  const displayName = (value: ProviderModel) => value.name && value.name !== value.id ? `${value.name} · ${value.id}` : value.id;
  const feedbackId = `${label}-model-search-results`;
  return <>
    <label>搜索上游模型<input type="search" aria-label={`${label}搜索模型`} aria-describedby={feedbackId} value={search} disabled={list?.loading || !models.length} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} placeholder="输入模型名称或 ID，不区分大小写" /></label>
    <label>上游模型<select aria-label={`${label}上游模型`} aria-describedby={feedbackId} value={selected ? model : ''} disabled={list?.loading || !matches.length} onChange={event => onChange(event.target.value)}>
      <option value="">{list?.loading ? '正在获取模型…' : matches.length ? '选择上游模型' : models.length ? '没有匹配的模型' : '暂无可选模型'}</option>
      {selectedOutsideSearch && <option value={selected.id} disabled>当前选择：{displayName(selected)}（未匹配搜索）</option>}
      {matches.map(value => <option key={value.id} value={value.id}>{displayName(value)}</option>)}
    </select></label>
    <p id={feedbackId} className="hint" aria-live="polite" hidden={!query || !models.length}>{matches.length ? `匹配 ${matches.length} / ${models.length} 个模型。` : '没有匹配的模型，请更换关键词或清空搜索；也可以直接填写模型名称。'}</p>
  </>;
}

export function SettingsPage({ onBack, project }: { onBack: () => void; project?: Project }) {
  const [scope, setScope] = useState<'global' | 'project'>('global');
  return <SettingsForm key={scope} onBack={onBack} project={project} scope={scope} onScopeChange={setScope} />;
}

function SettingsForm({ onBack, project, scope, onScopeChange }: { onBack: () => void; project?: Project; scope: 'global' | 'project'; onScopeChange: (scope: 'global' | 'project') => void }) {
  const projectId = scope === 'project' ? project?.id : undefined;
  const [globalSettings, setGlobalSettings] = useState<Settings | null>(null);
  const [overrides, setOverrides] = useState<ProjectSettingsOverrides>({});
  const [revision, setRevision] = useState('0');
  const [settings, setSettings] = useState<Settings | null>(null); const [error, setError] = useState(''); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false);
  const [section, setSection] = useState<SettingsSection>(projectId ? 'models' : 'providers');
  const [modelRole, setModelRole] = useState<ModelRole>('writing');
  const [accountBusy, setAccountBusy] = useState(false);
  const [extensionsBusy, setExtensionsBusy] = useState(false);
  const [extensionsDirty, setExtensionsDirty] = useState(false);
  const [extensionsVisited, setExtensionsVisited] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupDirty, setCleanupDirty] = useState(false);
  const [cleanupVisited, setCleanupVisited] = useState(false);
  const [authorsVisited, setAuthorsVisited] = useState(false);
  const [authorsBusy, setAuthorsBusy] = useState(false);
  const [authorsDirty, setAuthorsDirty] = useState(false);
  const [savedSignature, setSavedSignature] = useState('');
  const [inputDraftInvalid, setInputDraftInvalid] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const signature = (value: Settings, local: ProjectSettingsOverrides = overrides) => JSON.stringify(projectId ? collectProjectOverrides(value, local) : value);
  const dirty = !!settings && (signature(settings) !== savedSignature || inputDraftInvalid);
  const [modelLists, setModelLists] = useState<Record<string, ModelList>>({});
  const parameterDrafts = useRef<Partial<Record<ModelRole, ModelParameters>>>({});
  const modelInputDrafts = useRef<Partial<Record<ModelRole, ModelInputDraft>>>({});
  const requests = useRef(new Map<string, ModelRequest>());
  const [lastTest, setLastTest] = useState<{ name: string; ok: boolean; message: string; capture?: CapturedModelResponse } | null>(null);
  const navigationBusy = busy || accountBusy || extensionsBusy || cleanupBusy || authorsBusy;
  const hasDraft = dirty || extensionsDirty || cleanupDirty || authorsDirty;
  const independentSection = ['account', 'extensions', 'cleanup', 'appearance', 'authors'].includes(section);
  useEffect(() => title.current?.focus(), []);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    api<Settings | ProjectSettingsView>(projectId ? `/projects/${projectId}/settings` : '/settings', { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      parameterDrafts.current = {};
      modelInputDrafts.current = {};
      if ('effective' in value) {
        setSettings(value.effective); setGlobalSettings(value.global); setOverrides(value.overrides); setRevision(value.revision); setSavedSignature(signature(value.effective, value.overrides));
      } else { setSettings(value); setSavedSignature(signature(value)); }
      setInputDraftInvalid(false);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [loadAttempt, projectId]);
  useEffect(() => {
    if (!hasDraft) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasDraft]);
  useEffect(() => () => { for (const request of requests.current.values()) { clearTimeout(request.timer); request.controller.abort(); } }, []);

  function back() { if (!navigationBusy && (!hasDraft || window.confirm('设置尚未保存，返回作品会放弃这些修改。确定返回吗？'))) onBack(); }
  function switchScope(next: 'global' | 'project') {
    if (next !== scope && !navigationBusy && (!hasDraft || window.confirm('当前设置尚未保存，切换范围会放弃这些修改。确定切换吗？'))) onScopeChange(next);
  }
  function inheritance(group: ModelRole | 'promptTemplates' | 'imageSettings', label: string) {
    if (!projectId || !settings || !globalSettings) return null;
    const custom = group === 'promptTemplates' || group === 'imageSettings' ? !!overrides[group] : !!overrides.tasks?.[group];
    return <div className="settings-inheritance"><div><strong>{custom ? '本作品单独设置' : '继承全局设置'}</strong><p className="hint">{custom ? '保存后仅对本作品的所有故事线生效。' : '此项跟随全局更新。选择单独设置后可修改。'}</p></div><button type="button" className="button secondary small" aria-label={`${label}${custom ? '恢复继承全局' : '单独设置'}`} disabled={busy} onClick={() => {
      const next = collectProjectOverrides(settings, overrides);
      if (group === 'promptTemplates') { if (custom) delete next.promptTemplates; else next.promptTemplates = structuredClone(settings.promptTemplates); }
      else if (group === 'imageSettings') { if (custom) delete next.imageSettings; else next.imageSettings = normalizeImageSettings(settings.imageSettings); }
      else { next.tasks = { ...next.tasks }; if (custom) delete next.tasks[group]; else next.tasks[group] = projectModelSettings(settings, group); }
      if (group !== 'promptTemplates' && group !== 'imageSettings') delete parameterDrafts.current[group];
      setOverrides(next); setSettings(resolveProjectSettings(globalSettings, next)); setError(''); setMessage('');
      requestAnimationFrame(() => setInputDraftInvalid(!!invalidField()));
    }}>{custom ? '恢复继承全局' : '单独设置'}</button></div>;
  }
  function showIssue(target: SettingsSection, text: string, field?: HTMLElement, task?: ModelRole) {
    setSection(target); setMessage(''); setError(text);
    const issueRole = task || roles.find(role => role.role === field?.closest('[data-model-role]')?.getAttribute('data-model-role'))?.role;
    if (issueRole) setModelRole(issueRole);
    if (field) requestAnimationFrame(() => {
      let parent = field.parentElement;
      while (parent && parent !== form.current) { if (parent instanceof HTMLDetailsElement) parent.open = true; parent = parent.parentElement; }
      field.focus(); field.scrollIntoView({ block: 'center' });
    });
  }
  function selectModelRole(role: ModelRole) { setModelRole(role); setMessage(''); }
  function navigateModelTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === 'ArrowRight' ? (index + 1) % roles.length
      : event.key === 'ArrowLeft' ? (index + roles.length - 1) % roles.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? roles.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault(); selectModelRole(roles[next].role);
    form.current?.querySelector<HTMLButtonElement>(`#settings-model-tab-${roles[next].role}`)?.focus();
  }
  function invalidField() {
    for (const target of sections) {
      const fields = form.current?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-settings-section="${target.id}"] input, [data-settings-section="${target.id}"] select, [data-settings-section="${target.id}"] textarea`);
      for (const field of fields || []) {
        const issue = fieldError(field);
        if (issue) return { target, field, issue };
      }
    }
  }

  function loadModels(provider: ProviderConnection, immediate = false) {
    const signature = connectionSignature(provider);
    const previous = requests.current.get(provider.id);
    if (!immediate && previous?.signature === signature) return;
    if (previous) { clearTimeout(previous.timer); previous.controller.abort(); }
    const request: ModelRequest = { signature, controller: new AbortController() };
    requests.current.set(provider.id, request);
    setModelLists(value => ({ ...value, [provider.id]: { signature, loading: true, models: [] } }));
    const run = async () => {
      try {
        const result = await api<{ models: ProviderModel[] }>('/settings/models', { method: 'POST', body: JSON.stringify({ provider }), signal: request.controller.signal });
        if (request.controller.signal.aborted || requests.current.get(provider.id) !== request) return;
        setModelLists(value => ({ ...value, [provider.id]: { signature, loading: false, models: result.models } }));
      } catch (e) {
        if (request.controller.signal.aborted || requests.current.get(provider.id) !== request) return;
        setModelLists(value => ({ ...value, [provider.id]: { signature, loading: false, models: [], error: (e as Error).message } }));
      }
    };
    if (immediate) void run();
    else request.timer = setTimeout(() => void run(), 300);
  }
  useEffect(() => {
    if (!settings) return;
    const selected = new Set(roles.map(role => settings[role.providerKey]).filter(Boolean));
    for (const [id, request] of requests.current) {
      if (!selected.has(id) || !settings.providers.some(provider => provider.id === id)) {
        clearTimeout(request.timer); request.controller.abort(); requests.current.delete(id);
      }
    }
    for (const provider of settings.providers) if (selected.has(provider.id)) loadModels(provider);
  }, [settings]);

  function updateProvider(index: number, patch: Partial<ProviderConnection>) { setMessage(''); setSettings(value => value && ({ ...value, providers: value.providers.map((p, i) => i === index ? { ...p, ...patch } : p) })); }
  function updateSelection(role: Role, providerId: string, model: string, inputDraft?: ModelInputDraft) {
    setMessage(''); setSettings(value => {
      if (!value) return value;
      // Keep the starting parameters and history while typing, without saving intermediate model names.
      const source = inputDraft?.settings ?? value;
      const previousProviderId = source[role.providerKey]; const previousModel = source[role.modelKey] ?? '';
      const previous = previousProviderId && previousModel.trim() ? getModelParameters(source, role.role, previousProviderId, previousModel) : inputDraft?.parameters ?? parameterDrafts.current[role.role];
      if (previous) parameterDrafts.current[role.role] = previous;
      const base = inputDraft ? { ...value, modelParameters: source.modelParameters, [role.providerKey]: previousProviderId, [role.modelKey]: previousModel } : value;
      const next = selectTaskModel(base, role.role, providerId, model, parameterDrafts.current[role.role]);
      if (providerId && model.trim()) parameterDrafts.current[role.role] = getModelParameters(next, role.role, providerId, model);
      return next;
    });
  }
  function updateRole(role: Role, providerId: string) { updateSelection(role, providerId, ''); }
  function updateModel(role: Role, model: string, input = false) { if (settings) updateSelection(role, settings[role.providerKey] ?? '', model, input ? modelInputDrafts.current[role.role] : undefined); }
  function startModelInput(role: Role) {
    if (!settings) return;
    const providerId = settings[role.providerKey]; const model = settings[role.modelKey] ?? '';
    const parameters = providerId && model.trim() ? getModelParameters(settings, role.role, providerId, model) : parameterDrafts.current[role.role] ?? defaultModelParameters();
    modelInputDrafts.current[role.role] = { settings, parameters };
  }
  function updateParameters(role: ModelRole, providerId: string, model: string, patch: Partial<ModelParameters>) {
    setMessage(''); setSettings(value => value && upsertModelParameters(value, role, providerId, model, { ...getModelParameters(value, role, providerId, model), ...patch }));
  }
  function updateTaskSettings<T extends keyof TaskSettings>(task: T, patch: Partial<TaskSettings[T]>) {
    setMessage(''); setSettings(value => {
      if (!value) return value;
      const tasks = normalizeTaskSettings(value.taskSettings);
      return { ...value, taskSettings: { ...tasks, [task]: { ...tasks[task], ...patch } } };
    });
  }
  function resetParameters(role: ModelRole, providerId: string, model: string) { setMessage(''); setSettings(value => value && upsertModelParameters(value, role, providerId, model, defaultModelParameters())); }
  function deleteProvider(providerId: string) {
    setMessage(''); setSettings(value => {
      if (!value) return value;
      const next = { ...value, providers: value.providers.filter(provider => provider.id !== providerId), modelParameters: value.modelParameters?.filter(profile => profile.providerId !== providerId) };
      for (const role of roles) if (next[role.providerKey] === providerId) { next[role.providerKey] = ''; next[role.modelKey] = ''; }
      if (next.imageSettings?.providerId === providerId) next.imageSettings = { ...next.imageSettings, providerId: '', model: '' };
      if (next.imageSettings?.promptProviderId === providerId) next.imageSettings = { ...next.imageSettings, promptProviderId: '', promptModel: '' };
      return next;
    });
  }
  async function save(testRole?: Role) {
    if (!settings || busy) return;
    for (const [index, provider] of (projectId ? [] : settings.providers).entries()) {
      const card = form.current?.querySelectorAll('.provider-card')[index];
      if (!provider.name.trim()) { showIssue('providers', `供应商 ${index + 1}：请填写供应商名称。`, card?.querySelector<HTMLInputElement>('input') || undefined); return; }
      let validAddress = false;
      try { const address = new URL(provider.baseUrl); validAddress = ['http:', 'https:'].includes(address.protocol) && !address.username && !address.password; } catch { /* Show the field error below. */ }
      if (!validAddress) { showIssue('providers', `${provider.name}：服务地址需填写完整的 http 或 https 地址，不能包含用户名或密码。`, card?.querySelector<HTMLInputElement>('input[type="url"]') || undefined); return; }
    }
    for (const role of roles) {
      if (projectId && !overrides.tasks?.[role.role]) continue;
      if (settings[role.providerKey] && !settings[role.modelKey]?.trim()) {
        showIssue('models', `${role.label}：已选择供应商，请选择或填写模型名称。`, form.current?.querySelector<HTMLInputElement>(`[aria-label="${role.label}模型名称"]`) || undefined); return;
      }
    }
    const imageConfig = normalizeImageSettings(settings.imageSettings);
    if ((!projectId || overrides.imageSettings) && imageConfig.providerId && !imageConfig.model) { showIssue('images', '生图：已选择供应商，请填写图片模型名称。'); return; }
    const field = invalidField();
    if (field) {
      const label = field.field.getAttribute('aria-label') || field.field.closest('label')?.firstChild?.textContent || '此字段';
      showIssue(field.target.id, `${field.target.label} · ${label}：${field.issue}`, field.field); return;
    }
    try { if (settings.promptTemplates) validatePromptTemplates(settings.promptTemplates); } catch (e) { showIssue('prompts', `提示词设置：${(e as Error).message}`); return; }
    const invalid = settings.modelParameters?.filter(profile => !projectId || profile.role && overrides.tasks?.[profile.role]).map(profile => {
      const provider = settings.providers.find(value => value.id === profile.providerId);
      const roleName = roles.find(value => value.role === profile.role)?.label || '模型设置';
      return { role: profile.role, name: `${roleName} · ${provider?.name || '供应商'} · ${profile.model}`, error: profile.maxOutputTokens >= profile.contextTokens ? '单次最大输出 tokens 必须小于上下文上限 tokens。' : provider && parameterError(profile, provider.protocol) };
    }).find(profile => profile.error);
    if (invalid) { showIssue('models', `${invalid.name}：${invalid.error}`, undefined, invalid.role); return; }
    setBusy(true); setError(''); setMessage(''); if (testRole) setLastTest(null);
    try {
      let saved: Settings;
      if (projectId) {
        const result = await put<ProjectSettingsView>(`/projects/${projectId}/settings`, { revision, overrides: collectProjectOverrides(settings, overrides) });
        saved = result.effective; setGlobalSettings(result.global); setOverrides(result.overrides); setRevision(result.revision); setSavedSignature(signature(saved, result.overrides));
      } else { saved = await put<Settings>('/settings', settings); setSavedSignature(signature(saved)); }
      setSettings(saved); setInputDraftInvalid(false);
      if (testRole) {
        const providerId = saved[testRole.providerKey]; const model = saved[testRole.modelKey];
        const result = await post<{ ok: boolean; message: string; inputTokens: number; outputTokens: number; capture?: CapturedModelResponse }>('/settings/test', { role: testRole.role, providerId, model, ...(projectId ? { projectId } : {}) });
        setLastTest({ name: `${testRole.label} · ${saved.providers.find(provider => provider.id === providerId)?.name || '供应商'} · ${model}`, ok: result.ok, message: result.message, capture: result.capture });
        if (result.ok) setMessage(`${result.message} · 输入 ${result.inputTokens} / 输出 ${result.outputTokens} tokens`);
        else setError(result.message);
      }
      else setMessage(projectId ? '作品设置已保存。' : '设置已保存。');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const tasks = normalizeTaskSettings(settings?.taskSettings);
  return <main className="settings-page" data-testid="settings-page" aria-label="设置页面">
    <header className="settings-header"><Brand /><button type="button" className="text-button" disabled={navigationBusy} onClick={back}><ArrowLeft size={16} />返回作品</button></header>
    <div className="settings-page-heading"><span className="eyebrow">偏好与创作配置</span><h1 ref={title} tabIndex={-1}>{projectId ? `《${project?.title}》作品设置` : '设置'}</h1><p>{projectId ? '默认继承全局，可分别覆盖任务模型、提示词和生图设置。供应商连接统一在全局管理。' : '配置模型服务、任务参数与提示词，调整外观，管理账号安全。'}</p>{project && <div className="settings-scope" role="group" aria-label="设置范围"><button type="button" aria-pressed={!projectId} disabled={navigationBusy} onClick={() => switchScope('global')}>全局设置</button><button type="button" aria-pressed={!!projectId} disabled={navigationBusy} onClick={() => switchScope('project')}>作品设置</button></div>}</div>
    <div className="settings-layout">
      <nav className="settings-navigation" aria-label="设置分类">{sections.filter(item => !projectId || ['models', 'prompts', 'images'].includes(item.id)).map(item => <button type="button" key={item.id} aria-current={section === item.id ? 'page' : undefined} className={section === item.id ? 'active' : ''} disabled={navigationBusy || !settings && item.id !== 'appearance'} onClick={() => { setSection(item.id); if (item.id === 'extensions') setExtensionsVisited(true); if (item.id === 'cleanup') setCleanupVisited(true); if (item.id === 'authors') setAuthorsVisited(true); setMessage(''); }}><item.icon size={17} /><span>{item.label}</span></button>)}<p className="hint">{projectId ? '修改只保存到当前作品。恢复继承也需保存后生效。仿写作者、供应商、外观、工具与技能、数据清理、账号安全在全局管理。' : '修改可跨分类保留。外观自动保存在当前浏览器。模型与创作设置统一保存；仿写作者、工具与技能、数据清理单独保存。'}</p></nav>
      <div className="settings-content">
        {!settings ? section === 'appearance' ? null : <section className="settings-loading" aria-label="设置加载状态">{loading ? <Spinner /> : <><Notice error={error} /><button type="button" className="button secondary" onClick={() => setLoadAttempt(value => value + 1)}><RefreshCw size={15} />重新加载设置</button></>}</section> : <form ref={form} className="settings-form form-stack" hidden={independentSection} inert={independentSection} noValidate onChange={() => setInputDraftInvalid(!!invalidField())} onSubmit={(e: FormEvent) => { e.preventDefault(); void save(); }}>
    <section data-settings-section="providers" hidden={section !== 'providers'} aria-label="供应商连接设置">
    <div className="settings-section-heading"><h2>供应商连接</h2><p>{sections[0].description}</p></div>
    <fieldset className="settings-section-fields form-stack" disabled={busy || !!projectId}>
    <div className="settings-providers">{settings.providers.map((provider, index) => <section className="provider-card" key={provider.id}>
      <div className="row between"><span className="eyebrow">供应商 {String(index + 1).padStart(2, '0')}</span><button type="button" className="icon-button danger-text" title="删除此供应商" aria-label={`删除供应商 ${provider.name}`} disabled={busy} onClick={() => deleteProvider(provider.id)}><Trash2 size={16} /></button></div>
      <div className="form-grid"><label>供应商名称<input required value={provider.name} onChange={e => updateProvider(index, { name: e.target.value })} placeholder="例如：我的模型服务商" /></label><label>接口协议<select aria-label="接口协议" value={provider.protocol} onChange={e => { const protocol = e.target.value as ProviderProtocol; const wasDefault = provider.baseUrl.replace(/\/+$/, '') === protocols[provider.protocol].url.replace(/\/+$/, ''); updateProvider(index, { protocol, ...(wasDefault ? { baseUrl: protocols[protocol].url } : {}) }); }}>{Object.entries(protocols).map(([key, value]) => <option key={key} value={key}>{value.name}</option>)}</select></label></div>
      <p className="hint">服务地址填写协议前缀（例如 /v1），不要填写完整生成接口。更换服务域名后，需要重新填写密钥。</p><label>服务地址<input required type="url" value={provider.baseUrl} onChange={e => updateProvider(index, { baseUrl: e.target.value })} placeholder="https://api.example.com/v1" /></label>
      {provider.hasUrlCredentials && <p className="notice error">原地址中的凭据已加密保留。请把密钥填入下面的独立字段，或明确清除凭据后保存。</p>}
      <label><span className="row"><KeyRound size={13} />API 密钥 {provider.hasKey && <span className="positive-text">已保存</span>}</span><input type="password" autoComplete="off" value={provider.apiKey || ''} onChange={e => updateProvider(index, { apiKey: e.target.value })} placeholder={provider.hasKey ? '留空保留现有密钥' : '输入密钥'} /></label>
      {(provider.hasKey || provider.hasUrlCredentials) && <label className="checkbox"><input type="checkbox" checked={!!provider.clearApiKey} onChange={e => updateProvider(index, { clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : provider.apiKey })} />保存时清除现有密钥</label>}
    </section>)}</div>
    <button className="button secondary align-start" type="button" disabled={busy} onClick={() => { setMessage(''); setSettings({ ...settings, providers: [...settings.providers, { id: crypto.randomUUID(), name: `供应商 ${settings.providers.length + 1}`, protocol: 'openai-chat', baseUrl: protocols['openai-chat'].url, apiKey: '' }] }); }}><Plus size={16} />添加供应商连接</button>
    {!settings.providers.length && <p className="hint">还没有供应商连接。添加连接后，可前往“任务模型”为各类任务选择模型。</p>}
    </fieldset></section>
    <section className="settings-role-card" data-settings-section="models" hidden={section !== 'models'} aria-label="任务模型设置">
    <div className="settings-section-heading"><h2>任务模型</h2><p>{sections[1].description}</p></div>
    <fieldset className="settings-section-fields form-stack" disabled={busy}>
    <div className="settings-model-tabs" role="tablist" aria-label="任务模型分页">{roles.map((role, index) => <button type="button" role="tab" key={role.role} id={`settings-model-tab-${role.role}`} aria-controls={`settings-model-panel-${role.role}`} aria-selected={modelRole === role.role} tabIndex={modelRole === role.role ? 0 : -1} onClick={() => selectModelRole(role.role)} onKeyDown={event => navigateModelTabs(event, index)}>{role.label}</button>)}</div>
    <div className="settings-task-grid">{roles.map(role => {
      const provider = settings.providers.find(value => value.id === settings[role.providerKey]);
      const list = provider && modelLists[provider.id]?.signature === connectionSignature(provider) ? modelLists[provider.id] : undefined;
      const model = settings[role.modelKey] || '';
      const modelName = model.trim();
      return <div key={role.role} id={`settings-model-panel-${role.role}`} className="settings-model-panel" role="tabpanel" aria-labelledby={`settings-model-tab-${role.role}`} data-model-role={role.role} hidden={modelRole !== role.role}>
      <section className="settings-task-card form-stack" aria-label={`${role.label}模型设置`}>
      {inheritance(role.role, role.label)}
      <fieldset key={`${role.role}-${!!overrides.tasks?.[role.role]}`} className="settings-section-fields form-stack" disabled={busy || !!projectId && !overrides.tasks?.[role.role]}>
        <h4>{role.label}</h4>
        {role.role === 'writing' && <>
          <div className="form-grid">
            <TaskNumber label="RPG 同章交互轮数上限" optional value={tasks.writing.maxToolRounds} min={1} max={100} placeholder="默认 24 轮" onChange={maxToolRounds => updateTaskSettings('writing', { maxToolRounds })} />
            <TaskNumber label="每次撰写保留原文章数" value={tasks.writing.recentChapterCount} max={100} onChange={recentChapterCount => updateTaskSettings('writing', { recentChapterCount })} />
          </div>
          <p className="hint">正式写作接收架构指引、默认上下文和指定资料，直接生成正文。</p>
          <p className="hint">自动附带最近 0～100 章的完整原文，默认 3 章，每章附有标题与章节标识。设为 0 时不自动附带整章全文，续写起点和摘要仍保留；其他正文可按需检索。章数越多，模型输入用量越大，仍受上下文上限约束。</p>
        </>}
        {role.role === 'extraction' && <>
          <label>输出模式<select aria-label="资料提取输出模式" value={tasks.extraction.outputMode ?? 'prompt'} onChange={e => updateTaskSettings('extraction', { outputMode: e.target.value as NonNullable<TaskSettings['extraction']['outputMode']> })}>
            <option value="prompt">提示词 JSON（默认）</option><option value="structured">结构化输出（JSON Schema）</option><option value="tool">工具调用（填写参数）</option>
          </select></label>
          <p className="hint">{tasks.extraction.outputMode === 'structured' ? '由接口按规定的数据结构生成资料，模型和网关需支持结构化输出。' : tasks.extraction.outputMode === 'tool' ? '让 AI 将资料填入提交工具的参数；收到参数即完成，无需再生成一轮回复。模型需支持工具调用。' : '通过提示词要求 AI 返回 JSON，兼容原有提取方式。'} 三种模式均检查原文依据；不支持时会报错，不自动切换模式。</p>
          <label className="checkbox"><input type="checkbox" aria-label="资料提取自动重试" checked={tasks.extraction.autoRetry} onChange={e => updateTaskSettings('extraction', { autoRetry: e.target.checked })} />资料提取失败后自动重试</label>
          <div hidden={!tasks.extraction.autoRetry}><div className="form-grid">
            <TaskNumber label="资料提取最多重试次数" value={tasks.extraction.maxRetries} max={10} disabled={!tasks.extraction.autoRetry} onChange={maxRetries => updateTaskSettings('extraction', { maxRetries })} />
            <TaskNumber label="资料提取重试间隔（秒）" value={tasks.extraction.retryDelayMs / 1000} max={300} step={0.001} disabled={!tasks.extraction.autoRetry} onChange={seconds => updateTaskSettings('extraction', { retryDelayMs: Math.round(seconds * 1000) })} />
          </div></div>
          <p className="hint">只重试资料提取，不重新生成正文。每次重试会再次调用模型，可能产生用量；0 次表示不重试。</p>
        </>}
        {role.role === 'planning' && <p className="hint">生成已发生剧情的压缩摘要候选，也用于未单独配置模型时的生图提示词优化。</p>}
        {role.role === 'architecture' && <>
          <TaskNumber label="检索轮数上限" optional value={tasks.architecture.maxToolRounds} min={1} max={100} placeholder="留空使用默认轮数" onChange={maxToolRounds => updateTaskSettings('architecture', { maxToolRounds })} />
          <TaskNumber label="最多额外参考章数" value={tasks.architecture.maxChapters} max={100} onChange={maxChapters => updateTaskSettings('architecture', { maxChapters })} />
          <p className="hint">每次生成先查资料、安排逻辑与节拍、拟好大纲，并在启用时登记插画。检索默认 6 轮，启用扩展时 16 轮，RPG 每轮默认 24 轮，玩家做出选择后重新架构。默认最多补充 5 章原文，设为 0 仍会拟定大纲。</p>
        </>}
        {role.role === 'imagePlacement' && <p className="hint">本章有新 CG 时，正文保存后按场景描述匹配段落。找不到可靠位置时，图片保留章节关联。</p>}
        <label>供应商<select aria-label={`${role.label}供应商`} value={settings[role.providerKey] ?? ''} onChange={e => updateRole(role, e.target.value)}><option value="">{role.role === 'architecture' ? '使用正文写作模型' : role.role === 'imagePlacement' ? '使用资料提取模型' : '暂不设置'}</option>{settings[role.providerKey] && !provider && <option value={settings[role.providerKey]}>连接已删除，请重新选择</option>}{settings.providers.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select></label>
        {provider && <>
          <UpstreamModelSelect key={connectionSignature(provider)} label={role.label} model={model} list={list} onChange={value => updateModel(role, value)} />
          <label>模型名称（可自定义）<input aria-label={`${role.label}模型名称`} value={model} onFocus={() => startModelInput(role)} onChange={e => updateModel(role, e.target.value, true)} onBlur={() => { delete modelInputDrafts.current[role.role]; }} placeholder="选择上方模型，或输入服务商提供的模型 ID" /></label>
          <div className="model-list-feedback"><span className="hint">{list?.loading ? '正在从供应商获取模型列表…' : list?.models.length ? `已获取 ${list.models.length} 个模型；也可以直接填写自定义模型名称。` : '可直接填写自定义模型名称。'}</span><button type="button" className="text-button" aria-label={`${role.label}刷新模型列表`} disabled={busy || list?.loading} onClick={() => loadModels(provider, true)}><RefreshCw size={13} />刷新列表</button></div>
          {list?.error && <p className="notice error model-list-error">获取模型列表失败：{list.error}</p>}
          {!list?.loading && !list?.error && list && !list.models.length && <p className="hint">供应商未返回可用模型，请填写自定义模型名称。</p>}
          {modelName ? <ProviderParameters writing={role.role === 'writing'} key={JSON.stringify([role.role, provider.id, modelName])} protocol={provider.protocol} parameters={getModelParameters(settings, role.role, provider.id, modelName)} onChange={patch => updateParameters(role.role, provider.id, modelName, patch)} onReset={() => resetParameters(role.role, provider.id, modelName)} /> : <p className="hint">选择或填写模型名称后可设置参数。新模型沿用当前任务的设置，已有模型恢复各自保存的参数；首次配置使用通用默认值。</p>}
          <button type="button" className="button secondary small" aria-label={`${role.label}保存并测试连接`} disabled={busy || !model.trim() || !provider.baseUrl} onClick={() => void save(role)}><PlugZap size={15} />保存并测试连接</button>
        </>}
      </fieldset></section></div>;
    })}</div><p className="hint">测试会保存全部设置，并按该任务所选模型的生成参数和输出上限发送一次真实请求，可能产生用量，不会自动重试。</p>
    {lastTest && <section className="settings-test-result"><div className="row between wrap"><h3>最近连接测试 · {lastTest.name}</h3><span className={`status-pill ${lastTest.ok ? 'completed' : 'failed'}`}>{lastTest.ok ? '成功' : '失败'}</span></div><p className="hint">以下是这一次测试留下的记录，之后修改设置不会改变它。</p><RequestDiagnostics key={`${lastTest.name}-${lastTest.capture?.request?.startedAt || lastTest.message}`} capture={lastTest.capture} filename="connection-test-diagnostics" showResponse /></section>}
    </fieldset></section>
    <section data-settings-section="prompts" hidden={section !== 'prompts'} aria-label="提示词编排设置">
      <div className="settings-section-heading"><h2>提示词编排</h2><p>{sections[2].description}</p></div>
      {inheritance('promptTemplates', '提示词编排')}
      <fieldset key={`prompts-${!!overrides.promptTemplates}`} className="settings-section-fields" disabled={busy || !!projectId && !overrides.promptTemplates}><PromptTemplatesPanel embedded projectScope={!!projectId} inherited={!!projectId && !overrides.promptTemplates} settings={settings} disabled={busy || !!projectId && !overrides.promptTemplates} onChange={value => { setMessage(''); setSettings(value); }} /></fieldset>
    </section>
    <section data-settings-section="images" hidden={section !== 'images'} aria-label="生图与自动插画设置">
      <div className="settings-section-heading"><h2>生图与自动插画</h2><p>{sections[3].description}</p></div>
      {inheritance('imageSettings', '生图与自动插画')}
      <fieldset key={`images-${!!overrides.imageSettings}`} className="settings-section-fields form-stack" disabled={busy || !!projectId && !overrides.imageSettings}><ImageSettingsEditor settings={settings} onChange={value => { setMessage(''); setSettings(value); }} /></fieldset>
    </section>
    <div className="settings-feedback" aria-live="polite">{error && <Notice error={error} />}{message && <div className="notice success" role="status"><CheckCircle2 size={17} />{message}</div>}</div>
    <footer className="settings-save-footer"><p className="hint">{dirty ? `有未保存的修改。保存会应用${projectId ? '本作品' : '全局'}的模型与创作设置。` : projectId ? '仅保存本作品已单独设置的项目，其余继续继承全局。' : '模型与创作设置共用一份配置，保存后统一生效。'}</p><button type="submit" className="button primary" disabled={busy}><Save size={16} />{busy ? '正在处理…' : '保存设置'}</button></footer>
  </form>}
        {!projectId && section === 'appearance' && <AppearancePanel />}
        {settings && section === 'account' && <AccountSecurity onBusyChange={setAccountBusy} />}
        {settings && authorsVisited && !projectId && <div hidden={section !== 'authors'} inert={section !== 'authors'}><AuthorLibraryPanel active={section === 'authors'} onDirtyChange={setAuthorsDirty} onBusyChange={setAuthorsBusy} /></div>}
        {settings && extensionsVisited && <div hidden={section !== 'extensions'} inert={section !== 'extensions'}><ExtensionsPanel onDirtyChange={setExtensionsDirty} onBusyChange={setExtensionsBusy} /></div>}
        {settings && !projectId && cleanupVisited && <div hidden={section !== 'cleanup'} inert={section !== 'cleanup'}><DataCleanupPanel onDirtyChange={setCleanupDirty} onBusyChange={setCleanupBusy} /></div>}
      </div>
    </div>
  </main>;
}

const imageNumberFields = [
  { key: 'temperature', label: '图片模型 Temperature', min: 0, max: 2, step: 0.1 },
  { key: 'topP', label: '图片模型 Top P', min: 0, max: 1, step: 0.01 },
  { key: 'topK', label: '图片模型 Top K', min: 1, max: 1000000, step: 1 },
  { key: 'seed', label: '图片随机种子', min: -2147483648, max: 4294967295, step: 1 },
  { key: 'maxOutputTokens', label: '图片模型最大输出 Token', min: 1, max: 32768, step: 1 },
  { key: 'steps', label: '采样步数', min: 1, max: 100, step: 1 },
  { key: 'guidanceScale', label: '提示词引导强度', min: 0, max: 20, step: 0.1 },
] as const;
const imageQualityNames: Record<string, string> = { auto: '自动', low: '低', medium: '中', high: '高', standard: '标准', hd: '高清', xhigh: '很高', max: '最高' };
const imageThinkingNames: Record<NonNullable<ImageSettings['thinkingLevel']>, string> = { minimal: '最少', low: '低', medium: '中', high: '高', xhigh: 'xhigh · 更高', max: 'max · 最大' };

export function ImageSettingsEditor({ settings, onChange }: { settings: Settings; onChange: (settings: Settings) => void }) {
  const image = normalizeImageSettings(settings.imageSettings); const capabilities = imageModelCapabilities(image);
  const patch = (value: Partial<ImageSettings>) => onChange({ ...settings, imageSettings: { ...image, ...value } });
  const changeImageModel = (value: Partial<ImageSettings>) => {
    const candidate: ImageSettings = { ...image, ...value }; const next = imageModelCapabilities(candidate);
    const common = new Set<keyof ImageSettings>(['providerId', 'model', 'protocol', 'size', 'quality', 'stylePrompt', 'autoPortrait', 'autoCG', 'timeoutMs', 'promptProviderId', 'promptModel', 'promptSystemPrompt', 'useCharacterReferences']);
    for (const key of Object.keys(candidate) as (keyof ImageSettings)[]) if (!common.has(key) && !next.supportedParams.includes(key)) Object.assign(candidate, { [key]: undefined });
    if (candidate.aspectRatio && candidate.aspectRatio !== 'auto' && !next.aspectRatios.includes(candidate.aspectRatio)) candidate.aspectRatio = undefined;
    if (candidate.imageSize && candidate.imageSize !== 'auto' && !next.imageSizes.includes(candidate.imageSize)) candidate.imageSize = undefined;
    if (candidate.thinkingLevel && !next.thinkingLevels.includes(candidate.thinkingLevel)) candidate.thinkingLevel = undefined;
    if (candidate.outputFormat && !next.outputFormats.includes(candidate.outputFormat)) candidate.outputFormat = undefined;
    if (candidate.inputFidelity && !next.inputFidelities.includes(candidate.inputFidelity)) candidate.inputFidelity = undefined;
    if (!next.qualityOptions.includes(candidate.quality)) candidate.quality = next.qualityOptions.includes('auto') ? 'auto' : (next.qualityOptions[0] || 'auto') as ImageSettings['quality'];
    if (candidate.size !== 'auto' && !next.sizes.includes(candidate.size) && !next.customSize) candidate.size = 'auto';
    onChange({ ...settings, imageSettings: candidate });
  };
  const supports = (key: keyof ImageSettings) => capabilities.supportedParams.includes(key);
  const fallbackId = settings.planningProviderId && settings.planningModel ? settings.planningProviderId : settings.writingProviderId;
  const fallbackName = settings.providers.find(provider => provider.id === fallbackId)?.name;
  const fallbackModel = settings.planningProviderId && settings.planningModel ? settings.planningModel : settings.writingModel;
  const pixelSizes = capabilities.sizes.filter(size => size !== 'auto');
  const currentAspectRatio = image.aspectRatio ?? (image.size === 'auto' ? 'auto' : image.size === '1024x1536' ? '2:3' : image.size === '1536x1024' ? '3:2' : '1:1');
  return <>
    <label>生图供应商<select aria-label="生图供应商" value={image.providerId} onChange={event => changeImageModel({ providerId: event.target.value, model: '' })}><option value="">暂不设置</option>{image.providerId && !settings.providers.some(provider => provider.id === image.providerId) && <option value={image.providerId}>连接已删除，请重新选择</option>}{settings.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></label>
    <label>图片接口<select aria-label="图片接口" value={image.protocol} onChange={event => changeImageModel({ protocol: event.target.value as ImageSettings['protocol'] })}><option value="openai-images">OpenAI 兼容 · Images</option><option value="gemini">Gemini · 图片生成</option><option value="together-images">Together · 图片生成</option></select></label>
    <label>图片模型名称<input aria-label="图片模型名称" maxLength={300} value={image.model} onChange={event => changeImageModel({ model: event.target.value })} placeholder="填写供应商提供的图片生成模型 ID" /></label>
    <p className="hint">图片接口复用供应商连接的服务地址和密钥。下方参数与参考图能力按所选协议和型号显示。</p>
    <section className="image-optimization-settings form-stack"><h3>AI 生图提示词</h3><p className="hint">手动绘图及其他插画使用此模型整理提示词；CG 同时参考前后文与相关资料。新自动 CG 由章节架构模型 直接给出提示词，提交后与正文同时生成；所需参考图未完成时等待，不再调用此优化模型。自动尺寸由相应的文字 AI 建议，固定设置优先。</p><div className="form-grid">
      <label>生图提示词优化供应商<select aria-label="生图提示词优化供应商" value={image.promptProviderId || ''} onChange={event => patch({ promptProviderId: event.target.value, promptModel: '' })}><option value="">自动使用摘要压缩或正文写作模型</option>{image.promptProviderId && !settings.providers.some(provider => provider.id === image.promptProviderId) && <option value={image.promptProviderId}>连接已删除，请重新选择</option>}{settings.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></label>
      <label>生图提示词优化模型<input aria-label="生图提示词优化模型" maxLength={300} value={image.promptModel || ''} onChange={event => patch({ promptModel: event.target.value })} placeholder={image.promptProviderId ? '填写此供应商的文字模型 ID' : fallbackModel || '自动使用已配置的文字模型'} /></label>
    </div>{!image.promptProviderId && <p className="hint">默认先使用摘要压缩模型，再使用正文写作模型。{fallbackName && fallbackModel ? `当前默认：${fallbackName} · ${fallbackModel}。` : '请先配置至少一个文字模型。'}</p>}<label>提示词优化系统要求（可选）<textarea aria-label="提示词优化系统要求" maxLength={10000} rows={3} value={image.promptSystemPrompt || ''} onChange={event => patch({ promptSystemPrompt: event.target.value })} placeholder="例如：按画面主体、构图、服装、环境、光线组织提示词，保留已确认的角色外貌。" /></label></section>
    <div className="form-grid image-dimension-fields">
      {capabilities.dimensionMode !== 'aspect-ratio' && <label>图片尺寸<select aria-label="图片尺寸" value={image.size} onChange={event => patch({ size: event.target.value as ImageSettings['size'], ...(capabilities.dimensionMode === 'width-height' ? { width: undefined, height: undefined } : {}) })}><option value="auto">AI 自行决定</option>{pixelSizes.map(size => <option key={size} value={size}>{size.replace('x', ' × ')}</option>)}{image.size !== 'auto' && !pixelSizes.includes(image.size) && <option value={image.size}>自定义 · {image.size.replace('x', ' × ')}</option>}</select></label>}
      {capabilities.customSize && capabilities.dimensionMode === 'size' && <label>自定义图片尺寸<input aria-label="自定义图片尺寸" pattern="[0-9]+x[0-9]+" value={image.size === 'auto' ? '' : image.size} onChange={event => patch({ size: event.target.value.trim() || 'auto' })} placeholder="例如 2048x2048；留空由 AI 决定" /></label>}
      {capabilities.dimensionMode === 'aspect-ratio' && <label>画幅比例<select aria-label="画幅比例" value={currentAspectRatio} onChange={event => patch({ aspectRatio: event.target.value, size: 'auto' })}><option value="auto">AI 自行决定</option>{capabilities.aspectRatios.map(ratio => <option key={ratio} value={ratio}>{ratio}</option>)}</select></label>}
      {supports('imageSize') && capabilities.imageSizes.length > 0 && <label>图片分辨率<select aria-label="图片分辨率" value={image.imageSize || ''} onChange={event => patch({ imageSize: event.target.value ? event.target.value as ImageSettings['imageSize'] : undefined })}><option value="">模型默认</option><option value="auto">AI 自行决定</option>{capabilities.imageSizes.map(size => <option key={size} value={size}>{size}</option>)}</select></label>}
      {capabilities.qualityOptions.length > 0 && <label>生成质量<select aria-label="生成质量" value={capabilities.qualityOptions.includes(image.quality) ? image.quality : ''} onChange={event => patch({ quality: (event.target.value || 'auto') as ImageSettings['quality'] })}>{!capabilities.qualityOptions.includes(image.quality) && <option value="">模型默认</option>}{capabilities.qualityOptions.map(quality => <option key={quality} value={quality}>{imageQualityNames[quality] || quality}</option>)}</select></label>}
      {capabilities.dimensionMode === 'width-height' && capabilities.customSize && <><label>自定义图片宽度<input aria-label="自定义图片宽度" type="number" min={capabilities.minDimension} max={capabilities.maxDimension} step={capabilities.dimensionMultiple} value={image.width ?? ''} onChange={event => patch({ width: event.target.value === '' ? undefined : Number(event.target.value) })} placeholder="留空按上方尺寸或 AI 选择" /></label><label>自定义图片高度<input aria-label="自定义图片高度" type="number" min={capabilities.minDimension} max={capabilities.maxDimension} step={capabilities.dimensionMultiple} value={image.height ?? ''} onChange={event => patch({ height: event.target.value === '' ? undefined : Number(event.target.value) })} placeholder="留空按上方尺寸或 AI 选择" /></label></>}
    </div>
    {capabilities.customSize && <p className="hint">自定义宽高需为 {capabilities.dimensionMultiple} 的倍数，单边 {capabilities.minDimension}～{capabilities.maxDimension} 像素。{capabilities.minPixels && capabilities.maxPixels ? `总像素 ${capabilities.minPixels.toLocaleString()}～${capabilities.maxPixels.toLocaleString()}。` : ''}{capabilities.maxAspectRatio ? `长边最多为短边的 ${capabilities.maxAspectRatio} 倍。` : ''}</p>}
    <div className="image-model-parameters form-stack"><h3>图片模型参数</h3><div className="form-grid">
      {imageNumberFields.filter(field => supports(field.key)).map(field => <label key={field.key}>{field.label}<input aria-label={field.label} type="number" min={field.min} max={field.max} step={field.step} value={image[field.key] ?? ''} onChange={event => patch({ [field.key]: event.target.value === '' ? undefined : Number(event.target.value) })} placeholder="模型默认" /></label>)}
      {supports('thinkingLevel') && <label>图片模型思考等级<select aria-label="图片模型思考等级" value={image.thinkingLevel || ''} onChange={event => patch({ thinkingLevel: event.target.value ? event.target.value as ImageSettings['thinkingLevel'] : undefined })}><option value="">模型默认</option>{capabilities.thinkingLevels.map(level => <option key={level} value={level}>{imageThinkingNames[level]}</option>)}</select><span className="hint">xhigh 和 max 需要生图服务支持。</span></label>}
      {supports('outputFormat') && <label>图片输出格式<select aria-label="图片输出格式" value={image.outputFormat || ''} onChange={event => patch({ outputFormat: event.target.value ? event.target.value as ImageSettings['outputFormat'] : undefined, ...(!['jpeg', 'webp'].includes(event.target.value) ? { outputCompression: undefined } : {}), ...(event.target.value === 'jpeg' && image.background === 'transparent' ? { background: 'opaque' as const } : {}) })}><option value="">模型默认</option>{capabilities.outputFormats.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}</select></label>}
      {supports('outputCompression') && ['jpeg', 'webp'].includes(image.outputFormat || '') && <label>JPEG／WebP 压缩质量<input aria-label="图片压缩质量" type="number" min={0} max={100} step={1} value={image.outputCompression ?? ''} onChange={event => patch({ outputCompression: event.target.value === '' ? undefined : Number(event.target.value) })} placeholder="模型默认" /></label>}
      {supports('background') && <label>图片背景<select aria-label="图片背景" value={image.background || 'auto'} onChange={event => patch({ background: event.target.value as ImageSettings['background'] })}>{capabilities.backgroundOptions.filter(background => image.outputFormat !== 'jpeg' || background !== 'transparent').map(background => <option key={background} value={background}>{{ auto: '自动', opaque: '不透明', transparent: '透明' }[background as 'auto' | 'opaque' | 'transparent'] || background}</option>)}</select></label>}
      {supports('inputFidelity') && <label>参考图保真度<select aria-label="参考图保真度" value={image.inputFidelity || ''} onChange={event => patch({ inputFidelity: event.target.value ? event.target.value as ImageSettings['inputFidelity'] : undefined })}><option value="">模型默认</option>{capabilities.inputFidelities.map(fidelity => <option key={fidelity} value={fidelity}>{fidelity === 'low' ? '低' : '高'}</option>)}</select></label>}
      {supports('moderation') && <label>图片内容审核<select aria-label="图片内容审核" value={image.moderation || 'auto'} onChange={event => patch({ moderation: event.target.value as ImageSettings['moderation'] })}><option value="auto">自动</option><option value="low">较低</option></select></label>}
    </div>{supports('systemInstruction') && <label>图片模型系统提示词<textarea aria-label="图片模型系统提示词" maxLength={32000} rows={3} value={image.systemInstruction || ''} onChange={event => patch({ systemInstruction: event.target.value })} placeholder="直接发送给图片模型的系统要求" /></label>}{supports('negativePrompt') && <label>负面提示词<textarea aria-label="负面提示词" maxLength={32000} rows={2} value={image.negativePrompt || ''} onChange={event => patch({ negativePrompt: event.target.value })} placeholder="希望避免出现在画面中的内容" /></label>}{supports('includeThoughts') && <label className="checkbox"><input type="checkbox" checked={!!image.includeThoughts} onChange={event => patch({ includeThoughts: event.target.checked })} />返回图片模型的思考内容</label>}{supports('searchGrounding') && <label className="checkbox"><input type="checkbox" checked={!!image.searchGrounding} onChange={event => patch({ searchGrounding: event.target.checked })} />使用 Google 搜索补充图片资料</label>}{supports('promptUpsampling') && <label className="checkbox"><input type="checkbox" checked={!!image.promptUpsampling} onChange={event => patch({ promptUpsampling: event.target.checked })} />供应商继续增强提示词</label>}{supports('disableSafetyChecker') && <label className="checkbox"><input type="checkbox" checked={!!image.disableSafetyChecker} onChange={event => patch({ disableSafetyChecker: event.target.checked })} />关闭供应商安全检查</label>}</div>
    <label>统一画风<textarea aria-label="统一画风" maxLength={10000} rows={3} value={image.stylePrompt} onChange={event => patch({ stylePrompt: event.target.value })} /></label>
    <label>生图超时（毫秒）<input aria-label="生图超时" type="number" min={1000} max={3600000} step={1000} value={image.timeoutMs} onChange={event => patch({ timeoutMs: Number(event.target.value) })} /></label>
    <label className="checkbox"><input type="checkbox" checked={image.useCharacterReferences !== false} onChange={event => patch({ useCharacterReferences: event.target.checked })} />CG 自动参考出场人物的已有立绘</label>
    <p className="hint image-reference-capability">{!capabilities.knownModel ? '自定义型号按所选图片协议发送请求，请使用支持对应生图与参考图能力的图片模型。' : capabilities.referenceMode === 'multiple' ? `当前型号支持多张参考图；本工作台最多使用 ${capabilities.maxReferences} 张，其中人物参考最多 ${capabilities.maxCharacterReferences} 人。` : capabilities.referenceMode === 'single' ? '当前型号支持一张参考图；修改已有 CG 时，这个位置用于原图。' : '当前型号不提供人物参考图，CG 根据人物资料绘制。'}AI 从对应场景选择人物，尚未完成的立绘不会作为参考图。</p>
    <label className="checkbox"><input type="checkbox" checked={image.autoPortrait} onChange={event => patch({ autoPortrait: event.target.checked })} />自动生成人物立绘并更新形象</label>
    <p className="hint">AI 根据剧情决定是否更新服装、发型或其他形象；新立绘成功并关联资料后启用，旧图保留。已有合适版本时可直接切换。参考图中的服装是否沿用，由 AI 结合当前场景决定。</p>
    <label className="checkbox"><input type="checkbox" checked={image.autoCG} onChange={event => patch({ autoCG: event.target.checked })} />场景变化或大场面时自动生成 CG</label>
    <p className="hint">插画与正文同时生成，仅等待实际需要的参考图。CG 附带场景描述，先关联本章，正文保存后由 CG 匹配模型单独匹配正文位置，与资料整理分别进行；人物立绘在资料确认后关联人物。写作页面和图册可查看进度，失败和中断由作者手动重试。</p>
  </>;
}
