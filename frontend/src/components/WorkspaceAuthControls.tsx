import React from 'react';
import { workbenchRepository } from '../services';
import { isDemoBrowseIdentity, sessionStore, useSessionStore } from '../services/sessionStore';

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  reviewer: '审核员',
  viewer: '只读账号（评委查看）',
  guest_demo: '只读账号',
};

const PERMISSION_MATRIX = [
  {
    role: '管理员',
    badge: '全部管理权限',
    caps: '配置 AI 模型与密钥、配置搜索引擎、管理关注网站、发起主动采集、冲突裁决、批准发布与导出',
  },
  {
    role: '审核员',
    badge: '业务编辑与裁决',
    caps: '管理关注网站与资料库熊猫、发起主动采集、裁决冲突、确认经验规则、批准发布与导出（不含 AI/搜索密钥）',
  },
  {
    role: '只读账号',
    badge: '只读查看与导出',
    caps: '查阅工作台概览、主动搜索历史与正文、冲突对比、待发布队列并下载 JSON / Excel（评委或外部核验使用）',
  },
];

export const AccountWorkspaceSettingsPanel: React.FC = () => {
  const session = useSessionStore();
  const user = session.auth.user;
  const demoBrowse = isDemoBrowseIdentity(user);

  const handleLogout = async () => {
    await workbenchRepository.logout();
  };

  return (
    <div className="space-y-5 text-[13px]">
      <section
        aria-label="当前账号与权限"
        className="p-5 border border-[var(--border-hairline)] rounded-[6px] bg-white space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)]">
              当前账号信息与服务状态
            </h2>
            <p className="text-[12.5px] text-[var(--ink-secondary)]">
              {user
                ? demoBrowse
                  ? '当前身份：演示浏览 · 只读（免登录查阅工作台数据，写操作已锁定；管理员可切换账号登录）'
                  : `已登录账号：${user.username} · 角色：${ROLE_LABELS[user.role] ?? user.role}`
                : '当前尚未登录。评委或外部核验请使用只读账号（viewer）登录；变更与采集请使用审核员或管理员账号。'}
            </p>
            {session.health && (
              <p className="text-[12px] text-[var(--ink-secondary)]">
                演示环境连接：
                <span
                  className={`font-medium ml-1 ${
                    session.health.reachable
                      ? 'text-[var(--status-update)]'
                      : 'text-[var(--status-verify)]'
                  }`}
                >
                  {session.health.reachable ? '已连接' : '启动中…'}
                </span>
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => sessionStore.openLoginModal()}
              className="h-9 px-3.5 rounded-[4px] bg-[var(--ink-primary)] text-white text-[13px] font-medium hover:opacity-90"
            >
              {user ? '切换账号' : '登录账号'}
            </button>
            {user && !demoBrowse && (
              <button
                type="button"
                onClick={handleLogout}
                className="h-9 px-3.5 rounded-[4px] border border-[var(--border-hairline)] bg-white text-[13px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                退出登录
              </button>
            )}
          </div>
        </div>

        <div className="border-t border-[var(--border-hairline)] pt-3.5">
          <h3 className="text-[13px] font-semibold text-[var(--ink-primary)] mb-2">
            三档正式角色权限对照
          </h3>
          <table className="w-full text-left border-collapse text-[12.5px]">
            <thead>
              <tr className="text-[var(--ink-secondary)] border-b border-[var(--border-hairline)]">
                <th className="py-2 pr-3 font-medium">角色</th>
                <th className="py-2 pr-3 font-medium">权限级别</th>
                <th className="py-2 font-medium">适用场景与能力边界</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {PERMISSION_MATRIX.map((row) => (
                <tr key={row.role}>
                  <td className="py-2.5 pr-3 font-medium text-[var(--ink-primary)] whitespace-nowrap">
                    {row.role}
                  </td>
                  <td className="py-2.5 pr-3 text-[var(--ink-secondary)] whitespace-nowrap">
                    {row.badge}
                  </td>
                  <td className="py-2.5 text-[var(--ink-secondary)]">{row.caps}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export const WorkspaceAuthControls: React.FC = () => <AccountWorkspaceSettingsPanel />;
