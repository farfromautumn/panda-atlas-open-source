export const COLD_START_RETRY_INTERVAL_MS = 2500;
export const COLD_START_LONG_WAIT_SECONDS = 90;

let startedAtMs: number | null = null;

export function markColdStartStart(): void {
  if (startedAtMs === null) {
    startedAtMs = Date.now();
  }
}

export function resetColdStart(): void {
  startedAtMs = null;
}

export function coldStartElapsedSeconds(): number {
  if (startedAtMs === null) return 0;
  return Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
}

export function coldStartStatusText(elapsedSeconds: number): string {
  if (!isRemoteApi()) return apiUnavailableMessage();
  if (elapsedSeconds >= COLD_START_LONG_WAIT_SECONDS) {
    return '启动时间较长，仍在重试…';
  }
  return '演示环境正在启动，首次打开通常需要 30–60 秒，正在自动重试…';
}
import { getApiBaseUrl } from './config';


function isRemoteApi(baseUrl = getApiBaseUrl()): boolean {
  try {
    const { hostname, protocol } = new URL(baseUrl, window.location.href);
    return (protocol === 'http:' || protocol === 'https:') &&
      hostname !== 'localhost' && hostname !== 'localhost.' &&
      hostname !== '[::1]' && !/^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

export function apiUnavailableMessage(baseUrl = getApiBaseUrl()): string {
  if (isRemoteApi(baseUrl)) {
    return '演示环境正在启动，暂时无法连接服务，首次打开通常需要 30–60 秒。';
  }
  return '无法连接本地后端。请确认服务已启动，并检查接口地址、端口和跨域配置后重试。';
}
