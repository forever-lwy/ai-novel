import { Pause, Play, RefreshCw, Square } from 'lucide-react';
import type { Job } from '../shared/types';
import { Notice } from './ui';

interface ControlProps { job: Job; busy: boolean; onAction: (action: 'pause' | 'resume' | 'retry' | 'cancel') => void }

export function GenerationRecovery({ job, busy, onAction }: ControlProps) {
  if (!['failed', 'paused'].includes(job.status) || job.pendingChoice) return null;
  const saved = !!job.generatedChapterId;
  const rpg = job.generationInput?.mode === 'rpg';
  const hasProgress = job.canResumeDraft || job.canResumeTools || job.canResumeArchitecture;
  const hint = saved ? '正文已保存，接下来只处理资料整理。'
    : job.canResumeArchitecture ? (job.canResumeDraft ? '本轮大纲和草稿已保存，可以按大纲从正文末尾续写。' : '本轮大纲已保存，继续生成会直接开始正式写作。')
    : job.canResumeTools ? (job.canResumeDraft ? '工具结果和草稿都已保存，继续生成会从正文末尾接着写。' : '工具返回的资料已保存，继续生成会用这些资料接着写。')
    : job.canResumeDraft ? '继续生成会从草稿末尾接着写。'
    : rpg ? '将从已保存的体验进度继续。' : '还没有收到正文，将按原要求生成。';
  const resume = hasProgress || job.status === 'paused';
  const label = (resume ? '继续' : '重试') + (saved ? '资料整理' : '生成');
  return <>
    <p className="hint">{hint}这次请求可能再次计费。</p>
    <div className="row wrap">
      <button className="button primary small" disabled={busy} onClick={() => onAction(resume ? 'resume' : 'retry')}>
        {resume ? <Play size={14} /> : <RefreshCw size={14} />}
        {busy ? '正在提交…' : label}
      </button>
      {(job.canResumeDraft || job.canResumeTools) && <button className="button secondary small" disabled={busy} onClick={() => onAction('retry')}><RefreshCw size={14} />{rpg ? '重试本轮' : '从头重新生成'}</button>}
    </div>
  </>;
}

export function GenerationControls({ job, busy, error, onAction }: ControlProps & { error?: string }) {
  const running = ['queued', 'running'].includes(job.status); const saved = !!job.generatedChapterId;
  return <section className="generation-controls" aria-label="生成控制" aria-busy={busy}>
    {job.error && job.status === 'failed' && <Notice error={job.error} />}{error && <Notice error={error} />}
    <GenerationRecovery job={job} busy={busy} onAction={onAction} />
    {job.status === 'cancelled' && <p className="hint">{saved ? '已停止资料整理，已保存正文仍然保留，可以退出生成查看。' : '已停止生成，收到的正文草稿仍然保留，可以下载或退出查看。'}</p>}
    {job.status === 'stale' && <p className="hint">故事版本已变化，当前草稿仍保留。请对照当前故事线后再开始新的生成。</p>}
    {running && saved && <p className="hint">正文已保存，资料整理正在进行；停止不会删除已保存的正文。</p>}
    <div className="row wrap">
      {running && <button className="button secondary small" disabled={busy} onClick={() => onAction('pause')}><Pause size={14} />暂停生成</button>}
      {(running || ['paused', 'failed'].includes(job.status)) && <button className="button secondary small" disabled={busy} onClick={() => onAction('cancel')}><Square size={14} />停止生成</button>}
    </div>
  </section>;
}
