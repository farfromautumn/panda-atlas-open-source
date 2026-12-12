import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Bot, Minus, PanelRight, PanelsTopLeft, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

export type ReviewPanelMode = 'docked' | 'floating' | 'minimized';

const MARGIN = 8;

function clampPosition(x: number, y: number) {
  const width = Math.min(440, window.innerWidth - MARGIN * 2);
  const height = Math.min(window.innerHeight * 0.78, 680);
  return {
    left: Math.max(MARGIN, Math.min(x, window.innerWidth - width - MARGIN)),
    top: Math.max(MARGIN, Math.min(y, window.innerHeight - height - MARGIN)),
  };
}

export function ReviewAssistantPanel({ mode, onModeChange, onRestore, name, children }: {
  mode: ReviewPanelMode;
  onModeChange: (mode: ReviewPanelMode) => void;
  onRestore: () => void;
  name: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();

  useEffect(() => {
    if (mode === 'minimized') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onModeChange('minimized');
    };
    const onResize = () => setPosition((current) =>
      current ? clampPosition(current.left, current.top) : current,
    );
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, [mode, onModeChange]);

  const startDrag = (event: PointerEvent<HTMLElement>) => {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button, a')) return;
    const rect = panel.current?.getBoundingClientRect();
    if (!rect) return;
    drag.current = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const start = drag.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (mode === 'docked' && Math.hypot(dx, dy) < 4) return;
    setPosition(clampPosition(start.left + dx, start.top + dy));
    if (mode === 'docked') onModeChange('floating');
  };

  if (mode === 'minimized') {
    return (
      <Button
        className="fixed bottom-3 right-3 z-40 h-9 rounded-full px-3 text-[12px] shadow-lg sm:bottom-4 sm:right-4 sm:h-9 sm:px-4"
        onClick={onRestore}
      >
        <Bot className="size-4" />
        <span className="hidden sm:inline">原文证据 · </span>AI 助手
      </Button>
    );
  }

  return (
    <aside
      ref={panel}
      role="dialog"
      aria-modal={false}
      aria-labelledby="review-assistant-heading"
      data-panel-mode={mode}
      style={mode === 'floating' ? position : undefined}
      className={`bg-card fixed z-40 flex w-[440px] min-w-0 flex-col overflow-hidden rounded-2xl border border-border shadow-xl ${
        mode === 'docked'
          ? 'bottom-2 right-2 h-[min(58dvh,560px)] max-w-[calc(100vw-16px)] lg:inset-y-auto lg:bottom-4 lg:right-4 lg:top-16 lg:h-auto lg:max-w-[calc(100vw-24px)]'
          : 'h-[min(78dvh,680px)] max-w-[calc(100vw-16px)]'
      }`}
    >
      <header
        className="flex touch-none select-none cursor-grab flex-wrap items-start justify-between gap-x-2 gap-y-1 border-b border-border px-3 py-3 active:cursor-grabbing"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onLostPointerCapture={() => { drag.current = null; }}
      >
        <div className="min-w-0">
          <h2 id="review-assistant-heading" className="text-sm font-semibold">原文证据与 AI 助手</h2>
          <p className="text-muted-foreground truncate text-[11px]" title={name}>{name}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (mode === 'floating') {
                onModeChange('docked');
              } else {
                const rect = panel.current?.getBoundingClientRect();
                if (rect) setPosition(clampPosition(rect.left, rect.top));
                onModeChange('floating');
              }
            }}
          >
            {mode === 'floating' ? <PanelRight /> : <PanelsTopLeft />}
            {mode === 'floating' ? '贴右停靠' : '自由悬浮'}
          </Button>
          <Button size="icon" variant="ghost" aria-label="最小化" title="最小化" onClick={() => onModeChange('minimized')}>
            <Minus />
          </Button>
          <Button size="icon" variant="ghost" aria-label="关闭" title="关闭" onClick={() => onModeChange('minimized')}>
            <X />
          </Button>
        </div>
      </header>
      {children}
    </aside>
  );
}
