import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MAX_AUTHOR_GUIDANCE, MAX_AUTHOR_PROFILE, type AuthorBook, type AuthorDetail, type AuthorOption, type WritingAuthor } from '../shared/author-style.js';
import { resolveModelConfig } from '../shared/model-settings.js';
import { compileTaskPrompt } from '../shared/prompt-templates.js';
import type { ModelRequest, ProviderConfig, Settings } from '../shared/types.js';
import { novelText } from './importer.js';
import { estimateModelRequestInputTokens, generateStructured, ModelOutputError, redactModelPayload, structuredRequest } from './providers.js';
import { HttpError } from './store.js';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FRAGMENT = 32000;
const editSchema = z.object({ name: z.string().trim().min(1).max(100), guidance: z.string().trim().max(MAX_AUTHOR_GUIDANCE).default('') }).strict();
const resultSchema = z.object({ profile: z.string().trim().min(1).max(MAX_AUTHOR_PROFILE) });
const authorParams = z.object({ id: z.string().uuid() });
const bookParams = authorParams.extend({ bookId: z.string().uuid() });
type BookQueue = 'author_books' | 'author_book_reanalysis';

/** A restored story can keep using its saved profile on an instance without the global library. */
export function resolveWritingAuthor(db: DatabaseSync, requested: string | null | undefined, previous?: WritingAuthor, chapterAuthor?: () => WritingAuthor | undefined): WritingAuthor | undefined {
  const id = requested === undefined ? previous?.id : requested;
  if (id == null) return undefined;
  const row = db.prepare('SELECT id,name,profile,guidance FROM authors WHERE id=?').get(id);
  const author = row ? row as unknown as WritingAuthor : previous?.id === id ? previous : chapterAuthor?.();
  if (!author || author.id !== id) throw new HttpError('找不到所选作者，请重新选择。', 404);
  if (!author.profile && !author.guidance) throw new HttpError('这位作者还没有写作设定，请先分析一本小说或保存手写设定。', 409);
  return author;
}

function analysisProvider(settings: Settings) {
  const role = settings.extractionProviderId ? 'extraction' : 'writing';
  const connection = settings.providers.find(item => item.id === settings[`${role}ProviderId`]);
  const model = settings[`${role}Model`] || connection?.model;
  if (!connection || !model) throw new HttpError('请在全局设置中配置资料提取模型，或在未选择资料提取供应商时配置正文写作模型。');
  return resolveModelConfig(settings, connection, model, role);
}

function fits(provider: ProviderConfig, request: ModelRequest) {
  return estimateModelRequestInputTokens(provider, request) + provider.maxOutputTokens <= provider.contextTokens;
}

/** Choose a contiguous fragment that fits the actual protocol body, including the running notes. */
function nextFragment(text: string, start: number, build: (fragment: string) => ModelRequest, provider: ProviderConfig) {
  const firstSize = text.codePointAt(start)! > 0xffff ? 2 : 1;
  let size = Math.min(text.length - start, MAX_FRAGMENT);
  while (size >= firstSize) {
    let end = start + size;
    if (end < text.length) {
      if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
      const paragraph = start + text.slice(start, end).lastIndexOf('\n') + 1;
      if (paragraph > start + size * 0.7) end = paragraph;
    }
    const request = build(text.slice(start, end));
    if (fits(provider, request)) return { request, end };
    if (size === firstSize) break;
    size = Math.max(firstSize, Math.floor(size / 2));
  }
  throw new HttpError('文风分析提示词和输出上限已占满模型上下文，请调整全局模型参数或缩短分析预设后继续。');
}

export class AuthorLibrary {
  private active = false;
  private worker?: Promise<void>;
  private controller = new AbortController();
  constructor(private db: DatabaseSync, private settings: () => Settings, private generate = generateStructured) {}

  start() {
    if (this.active) return;
    for (const queue of ['author_books', 'author_book_reanalysis']) {
      this.db.prepare(`UPDATE ${queue} SET status='failed', error='上次分析中断，可以从已保存进度继续。' WHERE status='running'`).run();
    }
    this.active = true;
    this.wake();
  }
  async close() { this.active = false; this.controller.abort(); await this.worker; }

  list(): AuthorOption[] {
    return this.db.prepare("SELECT id,name,(profile<>'' OR guidance<>'') AS ready FROM authors ORDER BY name,rowid").all()
      .map(row => ({ id: String(row.id), name: String(row.name), ready: Boolean(row.ready) }));
  }
  private author(id: string) {
    const row = this.db.prepare('SELECT id,name,profile,guidance,revision FROM authors WHERE id=?').get(id);
    if (!row) throw new HttpError('作者档案不存在。', 404);
    return row as unknown as Omit<AuthorDetail, 'books'>;
  }
  detail(id: string): AuthorDetail {
    const author = this.author(id);
    const books = this.db.prepare('SELECT id,filename,status,total,processed,analysis,error FROM author_books WHERE author_id=? ORDER BY rowid DESC').all(id) as unknown as AuthorBook[];
    const progress = this.db.prepare('SELECT id,status,processed,error FROM author_book_reanalysis WHERE author_id=?').all(id);
    const byBook = new Map(progress.map(({ id, ...rest }) => [id, rest as AuthorBook['reanalysis']]));
    return { ...author, books: books.map(book => ({ ...book, reanalysis: byBook.get(book.id) })) };
  }
  create(input: z.infer<typeof editSchema>) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO authors(id,name,guidance) VALUES(?,?,?)').run(id, input.name, input.guidance);
    return this.detail(id);
  }
  edit(id: string, input: z.infer<typeof editSchema> & { revision: number }) {
    this.author(id);
    const result = this.db.prepare('UPDATE authors SET name=?,guidance=?,revision=revision+1 WHERE id=? AND revision=?').run(input.name, input.guidance, id, input.revision);
    if (!result.changes) throw new HttpError('作者设定已在其他页面修改，请重新载入后再保存。', 409);
    return this.detail(id);
  }
  upload(id: string, filename: string, bytes: Buffer) {
    this.author(id);
    if (bytes.length > MAX_BYTES) throw new HttpError('小说文件不能超过 32 MiB。', 413);
    filename = basename(filename.replace(/\\/g, '/'));
    if (!/\.(txt|epub)$/i.test(filename) || filename.length > 255) throw new HttpError('请选择文件名在 255 字符以内的 TXT 或 EPUB 小说。');
    let text: string;
    try { text = novelText(filename, bytes); } catch (error) { throw new HttpError(error instanceof Error ? error.message : '无法读取小说。'); }
    if (!text) throw new HttpError('文件没有可读取的小说正文。');
    const digest = createHash('sha256').update(text).digest('hex');
    if (this.db.prepare('SELECT 1 FROM author_books WHERE author_id=? AND digest=?').get(id, digest)) throw new HttpError('这本小说已上传给该作者，可在参考小说中查看分析进度。', 409);
    this.db.prepare("INSERT INTO author_books(id,author_id,filename,digest,original,total,status) VALUES(?,?,?,?,?,?,'queued')")
      .run(randomUUID(), id, filename, digest, bytes, text.length);
    this.wake();
    return this.detail(id);
  }
  retry(id: string, bookId: string) {
    const book = this.db.prepare('SELECT status FROM author_books WHERE id=? AND author_id=?').get(bookId, id);
    if (!book) throw new HttpError('找不到这位作者的参考小说。', 404);
    if (book.status !== 'failed') throw new HttpError('只有中断或失败的分析可以继续。', 409);
    this.db.prepare("UPDATE author_books SET status='queued',error='' WHERE id=?").run(bookId);
    this.wake();
    return this.detail(id);
  }
  reanalyze(id: string, resume: boolean) {
    this.author(id);
    if (resume) {
      const retried = this.db.prepare("UPDATE author_book_reanalysis SET status='queued',error='' WHERE author_id=? AND status='failed'").run(id);
      if (!retried.changes) throw new HttpError('没有需要继续的重新提炼任务。', 409);
    } else {
      if (this.db.prepare('SELECT 1 FROM author_book_reanalysis WHERE author_id=? LIMIT 1').get(id)) throw new HttpError('已有重新提炼任务，请查看进度。', 409);
      const added = this.db.prepare(`INSERT INTO author_book_reanalysis(id,author_id)
        SELECT id,author_id FROM author_books WHERE author_id=? AND status='completed' ORDER BY rowid`).run(id);
      if (!added.changes) throw new HttpError('请先完成至少一本参考小说的分析。', 409);
    }
    this.wake();
    return this.detail(id);
  }
  original(id: string, bookId: string) {
    const row = this.db.prepare('SELECT filename,original FROM author_books WHERE id=? AND author_id=?').get(bookId, id);
    if (!row) throw new HttpError('找不到这位作者的参考小说。', 404);
    return { filename: String(row.filename), bytes: Buffer.from(row.original as Uint8Array) };
  }

  private nextBook(): { id: string; queue: BookQueue } | undefined {
    // A failed book pauses only its own rebuild. Other authors and new uploads can proceed.
    const stage = this.db.prepare(`SELECT id FROM author_book_reanalysis r WHERE status='queued'
      AND NOT EXISTS (SELECT 1 FROM author_book_reanalysis f WHERE f.author_id=r.author_id AND f.status='failed')
      ORDER BY rowid LIMIT 1`).get();
    if (stage) return { id: String(stage.id), queue: 'author_book_reanalysis' };
    const upload = this.db.prepare("SELECT id FROM author_books WHERE status='queued' ORDER BY rowid LIMIT 1").get();
    if (upload) return { id: String(upload.id), queue: 'author_books' };
  }
  private wake() {
    if (!this.active || this.worker) return;
    // Defer model work until the upload/queue write and its HTTP handler have finished.
    this.worker = Promise.resolve().then(async () => {
      while (this.active) {
        const next = this.nextBook();
        if (!next) break;
        const { id, queue } = next;
        this.db.prepare(`UPDATE ${queue} SET status='running' WHERE id=?`).run(id);
        try { await this.analyze(id, queue); }
        catch (error) {
          const message = this.controller.signal.aborted ? '分析已中断，可以从已保存进度继续。'
            : (error instanceof ModelOutputError && error.issues?.length ? `文风分析未完成：${error.issues[0].message}` : error instanceof Error ? error.message : '分析失败。');
          const safe = redactModelPayload(message, this.settings().providers.map(item => item.apiKey || '')).slice(0, 1000);
          this.db.prepare(`UPDATE ${queue} SET status='failed',error=? WHERE id=?`).run(safe, id);
        }
      }
    }).finally(() => {
      this.worker = undefined;
      if (this.active && this.nextBook()) this.wake();
    });
  }
  private async analyze(id: string, queue: BookQueue) {
    const book = this.db.prepare('SELECT author_id,filename,total FROM author_books WHERE id=?').get(id)!;
    const work = this.db.prepare(`SELECT processed,analysis FROM ${queue} WHERE id=?`).get(id)!;
    const authorId = String(book.author_id);
    const filename = String(book.filename);
    const settings = this.settings();
    const provider = analysisProvider(settings);
    const signal = this.controller.signal;
    const build = (sourceText: string) => structuredRequest({ ...compileTaskPrompt(settings.promptTemplates, 'authorStyle', { projectTitle: filename, sourceText }), signal });
    const analyze = async (request: ModelRequest) => {
      const { value } = await this.generate(provider, request, result => resultSchema.parse(result).profile);
      signal.throwIfAborted();
      return value;
    };
    let processed = Number(work.processed);
    let analysis = String(work.analysis);
    if (processed < Number(book.total)) {
      const original = this.db.prepare('SELECT original FROM author_books WHERE id=?').get(id)!;
      const text = novelText(filename, original.original as Uint8Array);
      while (processed < text.length) {
        const { end, request } = nextFragment(text, processed, fragment => build([
          '细读本段，更新这一本书的完整笔法笔记。抓住有辨识度的细节选择、句法和叙述距离，转述原文现象，再写成可移用于另一题材的落笔方法。比较前后片段，保留有依据的细节和适用条件；新反例用来校正概括。剔除旧笔记中的题材推断。',
          analysis && `本书前面片段的观察\n${analysis}`,
          `小说正文片段\n${fragment}`,
        ].filter(Boolean).join('\n\n')), provider);
        analysis = await analyze(request);
        processed = end;
        this.db.prepare(`UPDATE ${queue} SET analysis=?,processed=? WHERE id=?`).run(analysis, processed, id);
      }
    }
    const rebuilding = queue === 'author_book_reanalysis';
    const previous = rebuilding
      ? this.db.prepare("SELECT profile FROM author_book_reanalysis WHERE author_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(authorId)?.profile
      : this.author(authorId).profile;
    let profile = analysis;
    if (previous) {
      const request = build(`把两份笔记合成可用于全新题材的文笔档案。保留能辨认这位作者的细部和落笔顺序，给出观察依据与可执行的写法。跨书反复出现的写法可列为习惯；只在某类场面、某个视角或某一本书出现的手法写明适用条件。遇到反例，分别说明何时采用哪种写法。清除旧档案中对题材、主题、立场和剧情走向的偏好，切勿用抽象形容词取代具体笔法。\n\n已有作者档案\n${previous}\n\n新增小说的写作特点\n${analysis}`);
      if (!fits(provider, request)) throw new HttpError('合并作者档案超出模型上下文，请调整全局模型参数或分析预设后继续。本书分析已保存。');
      profile = await analyze(request);
    }
    // A book becomes part of the profile exactly once. Manual guidance is a separate column.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (rebuilding) this.finishReanalysis(authorId, id, profile);
      else {
        this.db.prepare('UPDATE authors SET profile=? WHERE id=?').run(profile, authorId);
        this.db.prepare("UPDATE author_books SET status='completed',error='' WHERE id=?").run(id);
        // An upload can finish after the user started a rebuild or while it is paused.
        // Fold its fresh notes into the staged profile too, without rereading the book.
        this.db.prepare(`INSERT INTO author_book_reanalysis(id,author_id,processed,analysis)
          SELECT id,author_id,processed,analysis FROM author_books WHERE id=?
          AND EXISTS (SELECT 1 FROM author_book_reanalysis WHERE author_id=?)`).run(id, authorId);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** Called inside the book completion transaction. No partial rebuild is visible to writers. */
  private finishReanalysis(authorId: string, bookId: string, profile: string) {
    this.db.prepare("UPDATE author_book_reanalysis SET profile=?,status='completed',error='' WHERE id=?").run(profile, bookId);
    if (this.db.prepare("SELECT 1 FROM author_book_reanalysis WHERE author_id=? AND status<>'completed' LIMIT 1").get(authorId)) return;
    this.db.prepare('UPDATE author_books SET analysis=r.analysis FROM author_book_reanalysis r WHERE author_books.id=r.id AND r.author_id=?').run(authorId);
    this.db.prepare('UPDATE authors SET profile=? WHERE id=?').run(profile, authorId);
    this.db.prepare('DELETE FROM author_book_reanalysis WHERE author_id=?').run(authorId);
  }
}

export function registerAuthorRoutes(app: FastifyInstance, library: AuthorLibrary) {
  app.get('/api/authors', async () => library.list());
  app.post('/api/authors', async request => library.create(editSchema.parse(request.body)));
  app.get('/api/authors/:id', async request => library.detail(authorParams.parse(request.params).id));
  app.put('/api/authors/:id', async request => library.edit(authorParams.parse(request.params).id, editSchema.extend({ revision: z.number().int().positive() }).parse(request.body)));
  app.post('/api/authors/:id/reanalyze', async request => {
    const { resume } = z.object({ resume: z.boolean().default(false) }).strict().parse(request.body ?? {});
    return library.reanalyze(authorParams.parse(request.params).id, resume);
  });
  app.post('/api/authors/:id/books', { bodyLimit: MAX_BYTES + 4096 }, async request => {
    const { id } = authorParams.parse(request.params);
    const file = await request.file({ limits: { fileSize: MAX_BYTES } });
    if (!file) throw new HttpError('请选择 TXT 或 EPUB 小说。');
    return library.upload(id, file.filename, await file.toBuffer());
  });
  app.post('/api/authors/:id/books/:bookId/retry', async request => {
    const { id, bookId } = bookParams.parse(request.params);
    return library.retry(id, bookId);
  });
  app.get('/api/authors/:id/books/:bookId/file', async (request, reply) => {
    const { id, bookId } = bookParams.parse(request.params);
    const file = library.original(id, bookId);
    return reply.type('application/octet-stream').header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`).send(file.bytes);
  });
}
