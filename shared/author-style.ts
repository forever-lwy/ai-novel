export const MAX_AUTHOR_PROFILE = 5000;
export const MAX_AUTHOR_GUIDANCE = 5000;

export interface WritingAuthor {
  id: string;
  name: string;
  profile: string;
  guidance: string;
}

export interface AuthorOption { id: string; name: string; ready: boolean }
export interface AuthorBook {
  id: string;
  filename: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  total: number;
  processed: number;
  analysis: string;
  error: string;
}
export interface AuthorDetail extends WritingAuthor { revision: number; books: AuthorBook[] }

export function formatWritingAuthor(author: WritingAuthor): string {
  return [
    `作者：${author.name}`,
    author.profile && `从小说提炼的写作特点\n${author.profile}`,
    author.guidance && `手写设定（优先采用）\n${author.guidance}`,
  ].filter(Boolean).join('\n\n');
}
