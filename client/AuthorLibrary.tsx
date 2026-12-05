import { useEffect, useState, type FormEvent } from 'react';
import { Feather, Plus, Save, Upload } from 'lucide-react';
import { MAX_AUTHOR_GUIDANCE, type AuthorDetail, type AuthorOption, type WritingAuthor } from '../shared/author-style';
import { api, post, put } from './api';
import { Notice, Spinner } from './ui';

const bookStatus = { queued: '等待分析', running: '正在分析', completed: '已纳入作者档案', failed: '分析未完成' };
const discardDraft = () => window.confirm('作者设定尚未保存，确定放弃这些修改吗？');

export function WritingAuthorSelect({ value, previous, disabled, onChange }: { value: string; previous?: WritingAuthor; disabled?: boolean; onChange: (id: string) => void }) {
  const [authors, setAuthors] = useState<AuthorOption[]>([]);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<AuthorOption[]>('/authors', { signal: controller.signal }).then(setAuthors).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [attempt]);
  return <div className="form-stack"><label>仿写作者<select aria-label="仿写作者" value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
    <option value="">不仿写</option>
    {value && !authors.some(author => author.id === value) && <option value={value}>{previous?.id === value ? previous.name : '先前选择的作者'}</option>}
    {authors.map(author => <option key={author.id} value={author.id} disabled={!author.ready}>{author.name}{author.ready ? '' : '（待添加设定）'}</option>)}
  </select><span className="hint">在全局设置的“仿写作者”中管理档案。本章完成后，下一章会沿用所选作者。</span></label>
    {error && <div><Notice error={error} /><button type="button" className="text-button" onClick={() => { setError(''); setAttempt(a => a + 1); }}>重新加载作者</button></div>}
  </div>;
}

interface PanelProps { active: boolean; onDirtyChange: (value: boolean) => void; onBusyChange: (value: boolean) => void }
export function AuthorLibraryPanel({ active, onDirtyChange, onBusyChange }: PanelProps) {
  const [authors, setAuthors] = useState<AuthorOption[]>();
  const [selected, setSelected] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => {
    const controller = new AbortController();
    api<AuthorOption[]>('/authors', { signal: controller.signal }).then(list => {
      if (controller.signal.aborted) return;
      setAuthors(list); setSelected(list[0]?.id ?? '');
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [attempt]);
  function select(id: string) {
    if (busy || (dirty && !discardDraft())) return;
    setDirty(false); setSelected(id);
  }
  function saved(author: AuthorDetail) {
    const option = { id: author.id, name: author.name, ready: !!(author.profile || author.guidance) };
    setAuthors(list => [...(list || []).filter(item => item.id !== author.id), option].sort((a, b) => a.name.localeCompare(b.name)));
    setDirty(false); setSelected(author.id);
  }
  return <section className="form-stack">
    <div className="row between wrap"><div className="settings-section-heading"><h2>仿写作者</h2><p>为作者保存参考小说和写作特点，在任意作品中选用。</p></div>
      {!!authors?.length && <button type="button" className="button secondary small" disabled={busy || !selected} onClick={() => select('')}><Plus size={15} />新建作者</button>}</div>
    {!authors ? error ? <><Notice error={error} /><button type="button" className="button secondary" onClick={() => { setError(''); setAttempt(a => a + 1); }}>重新加载作者</button></> : <Spinner /> : <>
      {!!authors.length && <label>作者档案<select aria-label="作者档案" value={selected} onChange={event => select(event.target.value)} disabled={busy}>
        <option value="">新建作者</option>{authors.map(author => <option key={author.id} value={author.id}>{author.name}</option>)}
      </select></label>}
      <AuthorEditor key={selected} id={selected} active={active} onSaved={saved} onDirty={setDirty} onBusy={setBusy} />
    </>}
  </section>;
}

function AuthorEditor({ id, active, onSaved, onDirty, onBusy }: {
  id: string; active: boolean; onSaved: (author: AuthorDetail) => void; onDirty: (v: boolean) => void; onBusy: (v: boolean) => void;
}) {
  const [detail, setDetail] = useState<AuthorDetail>();
  const [name, setName] = useState('');
  const [guidance, setGuidance] = useState('');
  const [revision, setRevision] = useState(0);
  const [base, setBase] = useState({ name: '', guidance: '' });
  const [file, setFile] = useState<File>();
  const [fileKey, setFileKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const dirty = name !== base.name || guidance !== base.guidance;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  function loadEditor(author: AuthorDetail) {
    setDetail(author); setName(author.name); setGuidance(author.guidance); setBase({ name: author.name, guidance: author.guidance }); setRevision(author.revision); setConflict(false);
  }
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    api<AuthorDetail>(`/authors/${id}`, { signal: controller.signal }).then(author => { if (!controller.signal.aborted) loadEditor(author); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [id, attempt]);
  const completedBooks = detail?.books.filter(book => book.status === 'completed') ?? [];
  const rebuildingBooks = completedBooks.filter(book => book.reanalysis);
  const rebuildFailed = rebuildingBooks.find(book => book.reanalysis?.status === 'failed');
  const reading = rebuildingBooks.find(book => book.reanalysis?.status === 'running');
  const pending = detail?.books.some(book => book.status === 'running' || book.status === 'queued')
    || (rebuildingBooks.length > 0 && !rebuildFailed);
  useEffect(() => {
    if (!active || !pending || busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await api<AuthorDetail>(`/authors/${id}`, { signal: controller.signal });
        if (!controller.signal.aborted) setDetail(next);
      } catch (e) { if (!controller.signal.aborted) setError((e as Error).message); }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 2000);
    }
    timer = setTimeout(refresh, 1500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [id, active, pending, busy]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); onBusy(true); setError('');
    try { await action(); } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); onBusy(false); }
  }
  function save(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      let author: AuthorDetail;
      try { author = id ? await put<AuthorDetail>(`/authors/${id}`, { name, guidance, revision }) : await post<AuthorDetail>('/authors', { name, guidance }); }
      catch (error) { if ((error as { status?: number }).status === 409) setConflict(true); throw error; }
      loadEditor(author); onSaved(author);
    });
  }
  function upload() {
    if (!file) return;
    if (file.size > 32 * 1024 * 1024) { setError('小说文件不能超过 32 MiB。'); return; }
    void run(async () => {
      const data = new FormData(); data.append('file', file);
      setDetail(await api<AuthorDetail>(`/authors/${id}/books`, { method: 'POST', body: data }));
      setFile(undefined); setFileKey(key => key + 1);
    });
  }
  function reanalyze() {
    if (!rebuildFailed && !window.confirm(`重新阅读已分析的 ${completedBooks.length} 本参考小说并提炼文笔？这会再次调用模型。全部完成后更新档案，手写设定单独保留。`)) return;
    void run(async () => setDetail(await post<AuthorDetail>(`/authors/${id}/reanalyze`, { resume: !!rebuildFailed })));
  }
  function reload() { if (!dirty || discardDraft()) { setError(''); setAttempt(a => a + 1); } }
  if (id && !detail) return error ? <><Notice error={error} /><button className="button secondary" onClick={reload}>重新加载档案</button></> : <Spinner text="正在读取作者档案…" />;
  return <>
    <form className="form-stack" onSubmit={save}>
      <label>作者名<input required maxLength={100} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
      <label>手写设定（可选）<textarea rows={3} maxLength={MAX_AUTHOR_GUIDANCE} value={guidance} disabled={busy} onChange={event => setGuidance(event.target.value)} placeholder="例如：对白简短，情绪通过动作表现。" />
        <span className="hint">写作时优先采用。每次分析新书都会保留这里的内容。</span></label>
      <div><button className="button primary" disabled={busy || !name.trim() || (!!id && !dirty)}><Save size={16} />{id ? '保存作者设定' : '创建作者'}</button></div>
    </form>
    {error && <Notice error={error} />}{conflict && <button type="button" className="button secondary" onClick={reload}>重新载入已保存的设定</button>}
    {detail && <>
      <section><div className="row between wrap"><h3><Feather size={16} /> 文笔档案</h3>
        {completedBooks.length > 0 && <button type="button" className="button secondary small" disabled={busy || (rebuildingBooks.length > 0 && !rebuildFailed)} onClick={reanalyze}>
          {rebuildFailed ? '继续重新提炼' : rebuildingBooks.length ? '正在重新提炼…' : '从原书重新提炼'}</button>}</div>
        {detail.profile ? <p className="author-analysis">{detail.profile}</p> : <p className="hint">上传参考小说后，这里会说明作者怎样取景、用词、安排对白和停顿。新故事的题材和情节由你决定。</p>}
        {rebuildingBooks.length > 0 && <p className="hint" role="status">重新提炼已完成 {rebuildingBooks.filter(book => book.reanalysis?.status === 'completed').length} / {rebuildingBooks.length} 本。
          {reading && `正在处理《${reading.filename}》，已读 ${Math.floor(reading.reanalysis!.processed / reading.total * 100)}%。`}全部完成后启用新档案。</p>}
        {rebuildFailed && <Notice error={`《${rebuildFailed.filename}》：${rebuildFailed.reanalysis!.error}`} />}
      </section>
      <section className="form-stack"><h3>参考小说</h3>
        <label>上传小说（TXT / EPUB）<input key={fileKey} type="file" accept=".txt,.epub" disabled={busy} onChange={event => setFile(event.target.files?.[0])} />
          <span className="hint">每本最多 32 MiB。使用全局资料提取模型逐段读完整本，长篇会产生多次模型请求。未配置资料提取供应商时沿用全局写作模型。</span></label>
        <div><button type="button" className="button secondary" disabled={busy || !file} onClick={upload}><Upload size={16} />上传并分析</button></div>
        {detail.books.map(book => <article key={book.id} className="author-book">
          <div className="row between wrap"><strong>{book.filename}</strong><span className="status-pill">{bookStatus[book.status]}</span></div>
          {book.status !== 'completed' && <div className="hint">{book.processed === book.total ? '全书已读完，等待合并进档案。' : `已分析 ${Math.floor(book.processed / book.total * 100)}%`}</div>}
          {book.status === 'failed' && <><Notice error={book.error} /><button type="button" className="text-button" disabled={busy} onClick={() => void run(async () => setDetail(await post<AuthorDetail>(`/authors/${id}/books/${book.id}/retry`)))}>继续分析</button></>}
          {book.analysis && <details><summary>查看本书分析</summary><p className="author-analysis">{book.analysis}</p></details>}
          <a className="text-button" href={`/api/authors/${id}/books/${book.id}/file`} download>下载原文件</a>
        </article>)}
      </section>
    </>}
  </>;
}
