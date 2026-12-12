import { getApiBaseUrl } from './config';

export type GuestPreset = 'latest' | 'official';

export interface GuestRun {
  id: number;
  preset: GuestPreset;
  status: 'running' | 'completed' | 'failed';
  created_at: string;
  attempts: number;
  failures: number;
  error: string | null;
  pages: { url: string; title: string; excerpt: string; published_on: string | null }[];
  events: { id: number; created_at: string; message: string }[];
}

export interface GuestStatus {
  run: GuestRun | null;
  runs: Pick<GuestRun, 'id' | 'preset' | 'created_at'>[];
  blocker: string | null;
  ai_enabled: boolean;
  remaining: number;
  limit: number;
  session?: string;
}

const path = '/api/v1/demo/collection';
const sessionKey = 'panda-collection-session';
let session = sessionStorage.getItem(sessionKey);

export function guestMessage(code: string) {
  const messages: Record<string, string> = {
    demo_collection_busy: '其他访客正在采集，请稍后再试。本次未使用体验额度。',
    demo_collection_quota_exhausted: '本场演示体验额度已用完，仍可查看自己的采集记录。',
    demo_collection_rate_limited: '启动请求过于频繁，请稍后重试。',
    demo_collection_no_pages: '本次采集未获得可展示的原文。',
    demo_collection_interrupted: '采集因服务重启中断，仍可查看已取得的原文。',
    demo_collection_storage_unavailable: '演示采集存储暂不可用。',
  };
  return messages[code] ?? '暂时无法使用演示采集。';
}

async function request<T>(suffix = '', options?: RequestInit): Promise<T> {
  const headers = new Headers(options?.headers);
  const sentSession = session;
  if (sentSession) headers.set('X-Panda-Collection-Session', sentSession);
  const response = await fetch(getApiBaseUrl() + path + suffix, {
    ...options, headers, credentials: 'omit', cache: 'no-store', redirect: 'error',
  }).catch(() => { throw new Error('暂时无法连接演示采集服务。'); });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(guestMessage(data?.detail));
  if (typeof data.session === 'string' && session === sentSession) {
    session = data.session;
    sessionStorage.setItem(sessionKey, data.session);
  }
  return data as T;
}

export const guestCollectionApi = {
  status: (runId?: number) => request<GuestStatus>(runId ? `?run_id=${runId}` : ''),
  start: (preset: GuestPreset) => request<GuestRun & { remaining: number }>('', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preset }),
  }),
};
