import React, { useState } from 'react';
import { workbenchRepository } from '../services';
import { sessionStore, useSessionStore } from '../services/sessionStore';

export const LoginModal: React.FC = () => {
  const session = useSessionStore();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!session.loginModalOpen) return null;

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const account = username.trim();
    if (!account || !password) {
      setErrorMsg('请输入用户名和密码。');
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await workbenchRepository.login(account, password);
      setUsername('');
      setPassword('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '登录失败，请检查用户名和密码，或稍后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="登录工作台"
      className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4"
      onClick={() => sessionStore.closeLoginModal()}
    >
      <div
        className="w-full max-w-[400px] bg-white border border-[var(--border-hairline)] rounded-[6px] p-6 space-y-4 text-[var(--ink-primary)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[16px] font-semibold">工作台账号登录</h2>
            <p className="mt-1 text-[12.5px] text-[var(--ink-secondary)]">
              单一正式核验工作台 · 免登录默认为只读演示浏览
            </p>
          </div>
          <button
            type="button"
            onClick={() => sessionStore.closeLoginModal()}
            aria-label="关闭登录弹窗"
            className="text-[12.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            关闭
          </button>
        </div>

        {(session.lastAuthNotice || errorMsg) && (
          <div
            role="alert"
            className="px-3 py-2 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[12.5px] text-[var(--status-conflict)] leading-snug"
          >
            {errorMsg ?? session.lastAuthNotice}
          </div>
        )}

        <form noValidate onSubmit={handleLogin} className="space-y-3 text-[13px]">
          <div className="space-y-1">
            <label htmlFor="auth-username" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
              用户名
            </label>
            <input
              id="auth-username"
              type="text"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setErrorMsg(null);
              }}
              autoComplete="username"
              required
              placeholder="输入管理员、审核员或只读账号"
              className="w-full h-9 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="auth-password" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
              密码
            </label>
            <input
              id="auth-password"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setErrorMsg(null);
              }}
              autoComplete="current-password"
              required
              placeholder="输入登录密码"
              className="w-full h-9 px-3 border border-[var(--border-hairline)] rounded-[4px] bg-white text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full h-9 rounded-[4px] bg-[var(--ink-primary)] text-white text-[13px] font-medium hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? '正在登录…' : '登录工作台'}
          </button>
        </form>

        <div className="pt-3 border-t border-[var(--border-hairline)] space-y-1 text-[11.5px] text-[var(--ink-secondary)] leading-relaxed">
          {session.health?.demoOpenReadonly && (
            <p>也可以使用「演示浏览 · 只读」身份查阅工作台。</p>
          )}
          <p className="text-[var(--ink-primary)]">支持管理员（admin）、审核员（reviewer）与只读账号（viewer）登录。</p>
        </div>
      </div>
    </div>
  );
};
