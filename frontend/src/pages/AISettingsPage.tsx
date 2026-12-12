import React, { useEffect, useState } from 'react';
import { workbenchRepository } from '../services';
import { apiRequest } from '../services/httpWorkbenchRepository';
import { useSessionStore } from '../services/sessionStore';
import { NavigateOptions, WorkbenchRoute } from '../types/verification';

interface Provider {
  id: string;
  name: string;
  base_url: string;
  models: string[];
  /** false 表示使用本机已登录的 CLI 会话，无需填写 API Key。 */
  requires_key?: boolean;
}

interface Configuration {
  provider: string;
  model: string;
  monthly_limit_yuan: number | string;
  timeout_seconds: number;
}

interface Settings {
  storage_ready: boolean;
  connection_mode?: 'simulated' | 'live';
  /** 本机是否检测到已登录的 CodeBuddy CLI 会话。 */
  local_cli_available?: boolean;
  workload_approved: boolean;
  providers: Provider[];
  saved: (Configuration & { revision: number; has_key: boolean; tested_at: string }) | null;
  environment: {
    provider: string;
    model: string;
    has_key: boolean;
    monthly_limit_yuan?: string;
    timeout_seconds?: number;
  } | null;
  defaults: Pick<Configuration, 'monthly_limit_yuan' | 'timeout_seconds'>;
  usage: {
    month: string;
    requests: number;
    input_tokens: number;
    output_tokens: number;
    charged_micros: number;
    reserved_micros: number;
    unconfirmed: number;
  };
}

const endpoint = '/api/v1/ai-service';
const inputClass =
  'block w-full h-9 rounded-[4px] border border-[var(--border-hairline)] bg-white px-3 text-[13px] text-[var(--ink-primary)] focus:border-[var(--ink-primary)] focus:outline-none disabled:bg-[var(--surface-subtle)]';
const primaryBtn =
  'h-9 px-4 rounded-[4px] bg-[var(--ink-primary)] text-white text-[13px] font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
const secondaryBtn =
  'h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[13px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors';

const money = (micros: number) =>
  new Intl.NumberFormat('zh-CN', {
    style: 'currency',
    currency: 'CNY',
    maximumFractionDigits: 6,
  }).format(micros / 1_000_000);

const formatBeijingTime = (raw: string | null | undefined): string => {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    dateStyle: 'short',
    timeStyle: 'short',
    hour12: false,
  }).format(dt);
};

export const AISettingsPanel: React.FC<{
  onNavigate?: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}> = () => {
  const session = useSessionStore();
  const isAdmin = session.auth.user?.role === 'admin';
  const allowed = isAdmin;

  const [settings, setSettings] = useState<Settings | null>(null);
  const [form, setForm] = useState<Configuration | null>(null);
  const [key, setKey] = useState('');
  const [receipt, setReceipt] = useState('');
  const [pending, setPending] = useState<'test' | 'save' | ''>('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [adminUsername, setAdminUsername] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  function apply(data: Settings) {
    setSettings(data);
    const saved = data.saved;
    const environment = data.environment;
    setForm(
      saved
        ? {
            provider: saved.provider,
            model: saved.model,
            monthly_limit_yuan: saved.monthly_limit_yuan,
            timeout_seconds: saved.timeout_seconds,
          }
        : environment
          ? {
              provider: environment.provider,
              model: environment.model,
              monthly_limit_yuan: environment.monthly_limit_yuan ?? data.defaults.monthly_limit_yuan,
              timeout_seconds: environment.timeout_seconds ?? data.defaults.timeout_seconds,
            }
          : {
              provider: data.providers[0].id,
              model: data.providers[0].models[0],
              ...data.defaults,
            },
    );
    setKey('');
    setReceipt('');
  }

  useEffect(() => {
    if (!allowed) return;
    let active = true;
    setError('');
    apiRequest<Settings>(endpoint + '/settings')
      .then((data) => {
        if (active) apply(data);
      })
      .catch((cause: Error) => {
        if (active) setError(cause.message);
      });
    return () => {
      active = false;
    };
  }, [allowed]);

  const handleAdminUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const user = adminUsername.trim();
    if (!user || !adminPassword) {
      setUnlockError('请输入管理员用户名和密码。');
      return;
    }
    setUnlockError(null);
    setUnlocking(true);
    try {
      const next = await workbenchRepository.login(user, adminPassword);
      setAdminPassword('');
      if (next.user?.role !== 'admin') {
        setUnlockError(`当前账号（${next.user?.display_name ?? user}）不是管理员角色，无法配置 AI 密钥。`);
      }
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : '管理员登录失败，请检查账号与密码，或稍后重试。');
    } finally {
      setUnlocking(false);
    }
  };

  const provider = settings?.providers.find((item) => item.id === form?.provider);
  const requiresKey = provider?.requires_key !== false;
  const existingKey = settings?.saved?.provider === form?.provider && settings?.saved?.has_key;
  const sameCredentials = existingKey && settings?.saved?.model === form?.model && !key.trim();
  const cap = form?.monthly_limit_yuan;
  const capText = cap === undefined ? '' : String(cap).trim();
  const validCap =
    capText !== '' &&
    Number.isFinite(Number(capText)) &&
    Number(capText) >= 0 &&
    Number(capText) <= 10000 &&
    /^\d+(\.\d{1,2})?$/.test(capText);
  const validTimeout =
    Number.isInteger(form?.timeout_seconds) && form!.timeout_seconds >= 5 && form!.timeout_seconds <= 90;
  const canTest =
    Boolean(settings?.storage_ready) &&
    validCap &&
    validTimeout &&
    (!requiresKey || Boolean(key.trim()) || Boolean(existingKey));

  function update(changes: Partial<Configuration>, invalidate = false) {
    if (!form) return;
    setForm({ ...form, ...changes });
    if (invalidate) setReceipt('');
    setNotice('');
    setError('');
  }

  async function submit(action: 'test' | 'save') {
    if (!form || !settings) return;
    setPending(action);
    setNotice('');
    setError('');
    const common = {
      provider: form.provider,
      model: form.model,
      monthly_limit_yuan: String(form.monthly_limit_yuan).trim(),
      timeout_seconds: form.timeout_seconds,
      api_key: key.trim() || null,
      expected_revision: settings.saved?.revision ?? 0,
    };
    try {
      if (action === 'test') {
        const result = await apiRequest<{ test_receipt: string }>(endpoint + '/test', {
          method: 'POST',
          body: JSON.stringify(common),
        });
        setReceipt(result.test_receipt);
        setNotice(
          settings.connection_mode === 'simulated'
            ? '模拟连接测试通过，请点击「保存配置」完成持久化。'
            : '连接测试通过，请点击「保存配置」使设置生效。',
        );
        void refreshUsage();
      } else {
        const result = await apiRequest<Settings>(endpoint + '/settings', {
          method: 'POST',
          body: JSON.stringify({ ...common, test_receipt: receipt || null }),
        });
        apply(result);
        setNotice('AI 服务配置已加密保存。');
        void workbenchRepository.checkHealth();
      }
    } catch (cause) {
      if (action === 'test') {
        setReceipt('');
        void refreshUsage();
      }
      setError(cause instanceof Error ? cause.message : '操作失败，请重试。');
    } finally {
      setPending('');
    }
  }

  async function refreshUsage() {
    try {
      const data = await apiRequest<Settings>(endpoint + '/settings');
      setSettings((current) => (current ? { ...current, usage: data.usage } : current));
    } catch {
      // A failed usage refresh must not hide the connection or save result.
    }
  }

  if (!isAdmin) {
    return (
      <section
        aria-label="管理员身份解锁"
        className="max-w-[520px] p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-4 text-[13px]"
      >
        <div className="space-y-1">
          <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">管理员身份解锁</h2>
          <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
            AI 模型厂商、加密 API Key 与月度预算控制仅限管理员操作
            {session.auth.user ? `（当前身份：${session.auth.user.display_name}）` : ''}。在此登录管理员账号后即可直接管理。
          </p>
        </div>

        {unlockError && (
          <p role="alert" className="px-3 py-2 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[12.5px] text-[var(--status-conflict)]">
            {unlockError}
          </p>
        )}

        <form noValidate onSubmit={handleAdminUnlock} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="ai-admin-username" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
              管理员账号
            </label>
            <input
              id="ai-admin-username"
              type="text"
              autoComplete="username"
              value={adminUsername}
              onChange={(e) => {
                setAdminUsername(e.target.value);
                setUnlockError(null);
              }}
              placeholder="输入管理员用户名"
              className={inputClass}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="ai-admin-password" className="block text-[12.5px] font-medium text-[var(--ink-secondary)]">
              登录密码
            </label>
            <input
              id="ai-admin-password"
              type="password"
              autoComplete="current-password"
              value={adminPassword}
              onChange={(e) => {
                setAdminPassword(e.target.value);
                setUnlockError(null);
              }}
              placeholder="输入管理员密码"
              className={inputClass}
            />
          </div>

          <button type="submit" disabled={unlocking} className={primaryBtn}>
            {unlocking ? '正在验证登录…' : '使用管理员账号登录'}
          </button>
        </form>
      </section>
    );
  }

  return (
    <div className="space-y-5 text-[13px]">
      {!settings && !error && (
        <p role="status" className="text-[var(--ink-secondary)]">
          正在读取 AI 服务配置…
        </p>
      )}

      {settings && form && provider && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit('save');
          }}
          className="space-y-5"
        >
          {!settings.storage_ready && (
            <div role="status" className="px-4 py-2.5 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)] text-[var(--status-conflict)]">
              密钥加密存储暂未启用，请确认服务端主密钥配置。
            </div>
          )}

          {!settings.saved && settings.environment && (
            <p
              role="status"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-[var(--border-hairline)] rounded-full bg-[var(--surface-subtle)] text-[12px] text-[var(--ink-secondary)]"
            >
              当前由云端环境变量提供默认配置（仅在服务端生效）
            </p>
          )}

          <fieldset disabled={Boolean(pending) || !settings.storage_ready} className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
            {/* Card 1: Provider & Default Model */}
            <section className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-white flex flex-col justify-between gap-3">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    ① 模型厂商与默认模型
                  </h2>
                  <span className="text-[11.5px] text-[var(--ink-secondary)]">
                    {settings.connection_mode === 'simulated'
                      ? '模拟厂商（演示密钥测试）'
                      : '直连厂商兼容接口'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">模型厂商</span>
                    <select
                      className={inputClass}
                      value={form.provider}
                      onChange={(event) => {
                        const selected = settings.providers.find((item) => item.id === event.target.value);
                        if (!selected) return;
                        setKey('');
                        update({ provider: selected.id, model: selected.models[0] }, true);
                      }}
                    >
                      {settings.providers.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">默认模型</span>
                    <select
                      className={inputClass}
                      value={form.model}
                      onChange={(event) => update({ model: event.target.value }, true)}
                    >
                      {provider.models.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--ink-secondary)]">兼容接口地址（只读）</span>
                <input
                  className={`${inputClass} font-mono-num text-[12px] bg-[var(--surface-subtle)] text-[var(--ink-secondary)]`}
                  value={provider.base_url}
                  readOnly
                />
              </label>
            </section>

            {/* Card 2: API Key / 凭据方式 */}
            <section className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-white flex flex-col justify-between gap-3">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    ② API Key / 凭据方式
                  </h2>
                  {requiresKey && existingKey && (
                    <span className="text-[11.5px] font-medium text-[var(--status-update)]">
                      已保存加密密钥
                    </span>
                  )}
                  {!requiresKey && (
                    <span className="text-[11.5px] font-medium text-[var(--status-update)]">
                      本机 CLI 会话
                    </span>
                  )}
                </div>

                {requiresKey ? (
                  <label className="block space-y-1.5">
                    <span className="block text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                      {existingKey
                        ? '已安全保存，留空则沿用原密钥直接复测或改预算；输入新值将覆盖原密钥。'
                        : '从模型厂商控制台复制 API Key（仅加密写入本地服务端，不在前端回显明文）。'}
                    </span>
                    <input
                      className={inputClass}
                      type="password"
                      autoComplete="new-password"
                      maxLength={512}
                      value={key}
                      placeholder={existingKey ? '已保存加密密钥 · 留空沿用原密钥' : '粘贴 API Key（如 sk-...）'}
                      onChange={(event) => {
                        setKey(event.target.value);
                        setReceipt('');
                        setError('');
                        setNotice('');
                      }}
                    />
                  </label>
                ) : (
                  <div
                    role="note"
                    className="space-y-1.5 px-3.5 py-3 border border-[var(--border-hairline)] rounded-[4px] bg-[var(--surface-subtle)]"
                  >
                    <p className="text-[12.5px] leading-relaxed text-[var(--ink-primary)]">
                      当前厂商使用本机已登录的官方 CodeBuddy CLI 会话，无需填写 API Key；仅本地工作台生效，可直接点击下方「测试连接」并保存。
                    </p>
                    {settings.local_cli_available === false && (
                      <p role="alert" className="text-[11.5px] leading-relaxed text-[var(--status-conflict)]">
                        本机暂未检测到可用的 CodeBuddy CLI 登录会话，请先在终端完成登录，再点击「测试连接」。
                      </p>
                    )}
                  </div>
                )}
              </div>

              <p className="text-[11.5px] font-mono-num text-[var(--ink-secondary)]">
                {settings.saved?.tested_at
                  ? `最近测试通过：${formatBeijingTime(settings.saved.tested_at)}（北京时间，版本 #${settings.saved.revision}）`
                  : '尚未记录连接测试通过时间'}
              </p>
            </section>

            {/* Card 3: Budget & Usage Control */}
            <section className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  ③ 费用与月度预算控制
                </h2>
                <span
                  className={`text-[11.5px] font-medium ${
                    settings.workload_approved
                      ? 'text-[var(--status-update)]'
                      : 'text-[var(--status-verify)]'
                  }`}
                >
                  {settings.workload_approved
                    ? '已获机构业务授权'
                    : '仅连接测试 · 业务待授权'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                    月度费用上限（元）
                  </span>
                  <input
                    className={`${inputClass} font-mono-num`}
                    type="number"
                    min="0"
                    max="10000"
                    step="0.01"
                    value={cap}
                    onChange={(event) => update({ monthly_limit_yuan: event.target.value })}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                    连接超时（秒，5–90）
                  </span>
                  <input
                    className={`${inputClass} font-mono-num`}
                    type="number"
                    min="5"
                    max="90"
                    value={form.timeout_seconds}
                    onChange={(event) => update({ timeout_seconds: Number(event.target.value) })}
                  />
                </label>
              </div>
              <p className="text-[11.5px] text-[var(--ink-secondary)]">
                按北京时间自然月估算费用；设为 0 暂停调用（最多保留 2 位小数）。
              </p>

              <div className="pt-2.5 border-t border-[var(--border-hairline)] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    本月用量参考（{settings.usage.month}）
                  </span>
                  <button
                    type="button"
                    className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline underline-offset-2"
                    onClick={() => void refreshUsage()}
                  >
                    刷新用量
                  </button>
                </div>

                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-[12px]">
                  <div>
                    <dt className="text-[var(--ink-secondary)]">请求数</dt>
                    <dd className="font-mono-num font-medium text-[var(--ink-primary)]">
                      {settings.usage.requests}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-secondary)]">已估算费用</dt>
                    <dd className="font-mono-num font-medium text-[var(--ink-primary)]">
                      {money(settings.usage.charged_micros)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-secondary)]">输入 / 输出 Token</dt>
                    <dd className="font-mono-num font-medium text-[var(--ink-primary)]">
                      {settings.usage.input_tokens} / {settings.usage.output_tokens}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-secondary)]">待确认费用预留</dt>
                    <dd className="font-mono-num font-medium text-[var(--ink-primary)]">
                      {money(settings.usage.reserved_micros)}（{settings.usage.unconfirmed}）
                    </dd>
                  </div>
                </dl>
              </div>
            </section>

            {/* Card 4: Connection Test & Save Result */}
            <section className="p-4 border border-[var(--border-hairline)] rounded-[6px] bg-white flex flex-col justify-between gap-3">
              <div className="space-y-2.5">
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  ④ 连接测试与保存状态
                </h2>
                <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                  连接测试仅向所选模型发送一条固定短句，厂商可能产生极小额度计费；最终费用以厂商账单为准。
                </p>

                {error && (
                  <p
                    role="alert"
                    className="px-3 py-2 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[12.5px] text-[var(--status-conflict)]"
                  >
                    {error}
                  </p>
                )}

                {notice && (
                  <p
                    role="status"
                    className="px-3 py-2 border border-[var(--border-hairline)] bg-[var(--surface-subtle)] rounded-[4px] text-[12.5px] text-[var(--status-update)]"
                  >
                    {notice}
                  </p>
                )}
              </div>

              <div className="space-y-2 pt-2 border-t border-[var(--border-hairline)]">
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    className={secondaryBtn}
                    disabled={!canTest}
                    onClick={() => void submit('test')}
                  >
                    {pending === 'test' ? '正在测试连接…' : '测试连接'}
                  </button>
                  <button
                    type="submit"
                    className={primaryBtn}
                    disabled={!validCap || !validTimeout || !(receipt || sameCredentials)}
                  >
                    {pending === 'save' ? '正在保存…' : '保存配置'}
                  </button>
                </div>
                {!receipt && !sameCredentials && (
                  <p className="text-[11.5px] text-[var(--ink-secondary)]">
                    更换厂商、模型或输入新密钥后，请先点击「测试连接」获取测试回执再保存。
                  </p>
                )}
              </div>
            </section>
          </fieldset>
        </form>
      )}
    </div>
  );
};
