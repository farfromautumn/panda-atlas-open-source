import { AdminPageHeader, AdminShell } from '../components/admin/AdminShell';
import { WorkspaceStatusStrip } from '../components/WorkspaceStatusStrip';
import type { NavigateOptions, WorkbenchRoute } from '../types/verification';
import { ExcelImportTasksContent } from './TasksPage';

export function IntakePage({
  onNavigate,
}: {
  onNavigate: (route: WorkbenchRoute, options?: NavigateOptions) => void;
}) {
  return (
    <AdminShell
      active="collect"
      onNavigate={onNavigate}
      status={<WorkspaceStatusStrip onNavigate={onNavigate} />}
    >
      <AdminPageHeader
        title="采集与任务"
        actions={<a href="#/admin/collect" className="text-sm font-medium text-primary hover:underline">AI 主动搜索与采集</a>}
      />
      <ExcelImportTasksContent onNavigate={onNavigate} />
    </AdminShell>
  );
}
