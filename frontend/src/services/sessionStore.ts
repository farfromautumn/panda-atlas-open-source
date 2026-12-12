import { useSyncExternalStore } from 'react';
import {
  AuthSession,
  AuthUser,
  DataMode,
  DatasetScope,
  HealthStatus,
} from '../types/verification';
import { getInitialDataMode } from './config';

const STORAGE_TOKEN_KEY = 'pv_v5_auth_token';
const STORAGE_USER_KEY = 'pv_v5_auth_user';

export interface SessionState {
  dataMode: DataMode;
  datasetScope: DatasetScope;
  auth: AuthSession;
  health: HealthStatus | null;
  loginModalOpen: boolean;
  lastAuthNotice: string | null;
}

function readPersistedAuth(): AuthSession {
  if (typeof window === 'undefined') {
    return { accessToken: null, user: null };
  }
  try {
    const accessToken = window.localStorage.getItem(STORAGE_TOKEN_KEY);
    const rawUser = window.localStorage.getItem(STORAGE_USER_KEY);
    const user = rawUser ? (JSON.parse(rawUser) as AuthUser) : null;
    if (!user || !accessToken || user.role === 'guest_demo') {
      window.localStorage.removeItem(STORAGE_TOKEN_KEY);
      window.localStorage.removeItem(STORAGE_USER_KEY);
      return { accessToken: null, user: null };
    }
    return { accessToken, user };
  } catch {
    return { accessToken: null, user: null };
  }
}

function persistAuth(session: AuthSession): void {
  if (typeof window === 'undefined') return;
  try {
    if (session.user && session.accessToken && session.user.role !== 'guest_demo') {
      window.localStorage.setItem(STORAGE_USER_KEY, JSON.stringify(session.user));
      window.localStorage.setItem(STORAGE_TOKEN_KEY, session.accessToken);
    } else {
      window.localStorage.removeItem(STORAGE_USER_KEY);
      window.localStorage.removeItem(STORAGE_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota or private browsing errors cleanly
  }
}

export function isViewerRole(user: AuthUser | null): boolean {
  return user?.role === 'viewer' || user?.role === 'guest_demo';
}

export function isDemoBrowseIdentity(user: AuthUser | null): boolean {
  return Boolean(user && user.role === 'viewer' && user.username === 'demo');
}

export function canAccessOfficialScope(user: AuthUser | null): boolean {
  return Boolean(user && user.role !== 'guest_demo');
}

export function canWriteReviewActions(
  user: AuthUser | null,
  _dataMode?: DataMode,
  _scope?: DatasetScope,
): boolean {
  return Boolean(user && (user.role === 'reviewer' || user.role === 'admin'));
}

export function canModifySourceWhitelist(user: AuthUser | null, _dataMode?: DataMode): boolean {
  return Boolean(user && (user.role === 'reviewer' || user.role === 'admin'));
}

export function canTriggerPaidVerification(user: AuthUser | null, _dataMode?: DataMode): boolean {
  return Boolean(user && (user.role === 'reviewer' || user.role === 'admin'));
}

export function canManageAdminSettings(user: AuthUser | null): boolean {
  return user?.role === 'admin';
}

/**
 * 云端全量体验（demo_full_experience）以服务端演示管理员身份放行写操作，
 * 浏览器端没有 accessToken，请求不带 Authorization 头，由后端会话判定身份。
 */
export function hasDemoFullWriteAccess(
  user: AuthUser | null,
  health: HealthStatus | null,
): boolean {
  if (!user || isViewerRole(user) || health?.mirrorReadOnly) return false;
  return Boolean(health?.demoFullExperience) && canWriteReviewActions(user);
}

/** 是否可以用「无 token 演示会话」读取管理端队列（有 token 时照常走登录会话）。 */
export function canReadAdminQueues(
  user: AuthUser | null,
  health: HealthStatus | null,
  accessToken: string | null,
): boolean {
  if (accessToken) return true;
  if (!user || isViewerRole(user)) return false;
  return Boolean(health?.demoFullExperience);
}

const initialAuth = readPersistedAuth();

let state: SessionState = {
  dataMode: getInitialDataMode(),
  datasetScope: 'institution_official',
  auth: initialAuth,
  health: null,
  loginModalOpen: false,
  lastAuthNotice: null,
};

const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

export const sessionStore = {
  getSnapshot(): SessionState {
    return state;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setDataMode(_mode: DataMode): void {
    state = { ...state, dataMode: 'api', lastAuthNotice: null };
    notify();
  },

  setDatasetScope(_scope: DatasetScope): boolean {
    state = { ...state, datasetScope: 'institution_official', lastAuthNotice: null };
    notify();
    return true;
  },

  setAuthSession(accessToken: string | null, user: AuthUser | null): void {
    const nextAuth: AuthSession = { accessToken, user };
    persistAuth(nextAuth);
    state = {
      ...state,
      dataMode: 'api',
      datasetScope: 'institution_official',
      auth: nextAuth,
      loginModalOpen: false,
      lastAuthNotice: null,
    };
    notify();
  },

  clearAuthSession(notice?: string): void {
    const cleared: AuthSession = { accessToken: null, user: null };
    persistAuth(cleared);
    state = {
      ...state,
      auth: cleared,
      datasetScope: 'institution_official',
      lastAuthNotice: notice ?? null,
    };
    notify();
  },

  handleUnauthorized(message?: string): void {
    const cleared: AuthSession = { accessToken: null, user: null };
    persistAuth(cleared);
    state = {
      ...state,
      auth: cleared,
      datasetScope: 'institution_official',
      loginModalOpen: true,
      lastAuthNotice: message ?? '登录状态已失效或未认证，请使用工作台账号重新登录。',
    };
    notify();
  },

  setHealth(health: HealthStatus | null): void {
    state = { ...state, health };
    notify();
  },

  openLoginModal(notice?: string): void {
    state = {
      ...state,
      loginModalOpen: true,
      lastAuthNotice: notice ?? state.lastAuthNotice,
    };
    notify();
  },

  closeLoginModal(): void {
    state = { ...state, loginModalOpen: false };
    notify();
  },

  clearNotice(): void {
    state = { ...state, lastAuthNotice: null };
    notify();
  },
};

export function useSessionStore(): SessionState {
  return useSyncExternalStore(
    sessionStore.subscribe,
    sessionStore.getSnapshot,
    sessionStore.getSnapshot,
  );
}
