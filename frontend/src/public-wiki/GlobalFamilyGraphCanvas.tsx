import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Maximize2,
  Minus,
  Plus,
  Search,
  SlidersHorizontal,
  Sprout,
  X,
} from 'lucide-react';
import {
  fetchPublicGlobalFamilyGraph,
  lifeStatusLabel,
  publicMediaUrl,
  type PublicGlobalGraphNode,
  type PublicGlobalGraphResponse,
  type PublicLifeStatus,
} from './publicApi';

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 3.5;
const ALPHA_STOP = 0.02;
const TICK_FRICTION = 0.82;
const MAX_SPEED = 16;
const REPULSION_RANGE = 300;
const REPULSION_GAIN = 2600;
const SPRING_STIFFNESS = 0.016;

const CLUSTER_COLORS = [
  '#244C6E', '#B57B38', '#3B749F', '#1F6E58', '#526B84', '#A9694E', '#358597', '#8E7355',
];
const CLUSTER_OVERFLOW_COLOR = '#8A9CAE';
const ISOLATED_COLOR = '#BCC8D4';
const LIFE_COLORS: Record<PublicLifeStatus, string> = {
  living: '#1F6E58',
  deceased: '#B57B38',
  unknown: '#7A8C9E',
};
const GENDER_COLORS: Record<string, string> = { 雌性: '#BF6753', 雄性: '#2B5F82' };
const GENDER_UNKNOWN = '#90A0B0';

const LINK_ALPHA_DEFAULT = 0.05;
const EMBED_LINK_ALPHA_DEFAULT = 0.34;
const LABEL_THRESHOLD_DEFAULT = 0.42;

const STAGE_CLASS =
  'relative isolate w-full min-h-[540px] h-[68vh] overflow-hidden rounded-[26px] border border-[#DCE4EC] shadow-[0_26px_70px_-30px_rgba(20,33,46,0.28)]';
const EMBED_STAGE_CLASS =
  'relative isolate w-full min-h-[440px] h-[54vh] overflow-hidden rounded-[26px] border border-[#DCE4EC] shadow-[0_26px_70px_-30px_rgba(20,33,46,0.28)]';
const STAGE_BACKDROP: React.CSSProperties = {
  backgroundColor: '#F4F7FA',
  backgroundImage:
    'radial-gradient(ellipse 62% 58% at 50% 42%, rgba(220,232,244,0.85) 0%, rgba(244,247,250,0) 70%), radial-gradient(rgba(36,76,110,0.12) 1px, transparent 1.1px)',
  backgroundSize: 'auto, 22px 22px',
};

type LifeFilter = 'all' | PublicLifeStatus;
type ColorMode = 'cluster' | 'life' | 'gender';

interface SimNode {
  index: number;
  id: string;
  name: string;
  studbookId: string | null;
  gender: string | null;
  lifeStatus: PublicLifeStatus;
  kinship: number;
  clusterId: number;
  photoUrl: string | null;
  relationLabel: string | null;
  x: number;
  y: number;
  vx: number;
  vy: number;
  labelWidth: number;
}

interface SimLink {
  a: number;
  b: number;
  relation: string;
}

interface SimRuntime {
  nodes: SimNode[];
  links: SimLink[];
  neighbors: number[][];
  visible: boolean[];
  isolated: number[];
  fx: Float64Array;
  fy: Float64Array;
  alpha: number;
  settled: boolean;
}

interface Camera {
  x: number;
  y: number;
  scale: number;
}

interface CameraTween {
  from: Camera;
  to: Camera;
  startedAt: number;
  duration: number;
}

interface PhysicsParams {
  repulsion: number;
  linkDistance: number;
  gravity: number;
}

interface ViewSettings {
  colorMode: ColorMode;
  nodeScale: number;
  linkAlpha: number;
  labelThreshold: number;
}

interface PointerSpot {
  x: number;
  y: number;
}

interface DragState {
  mode: 'pan' | 'node';
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  nodeIndex: number;
  grabWorldX: number;
  grabWorldY: number;
}

interface PinchState {
  ids: [number, number];
  startDist: number;
  cam: Camera;
  midWorldX: number;
  midWorldY: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function colorForNode(node: SimNode, mode: ColorMode): string {
  if (mode === 'life') {
    return LIFE_COLORS[node.lifeStatus] || LIFE_COLORS.unknown;
  }
  if (mode === 'gender') {
    return GENDER_COLORS[node.gender || ''] || GENDER_UNKNOWN;
  }
  if (node.clusterId === 0) return ISOLATED_COLOR;
  if (node.clusterId <= CLUSTER_COLORS.length) return CLUSTER_COLORS[node.clusterId - 1];
  return CLUSTER_OVERFLOW_COLOR;
}

function clusterColor(clusterId: number): string {
  if (clusterId === 0) return ISOLATED_COLOR;
  if (clusterId <= CLUSTER_COLORS.length) return CLUSTER_COLORS[clusterId - 1];
  return CLUSTER_OVERFLOW_COLOR;
}

function baseNodeRadius(node: SimNode): number {
  return 2.6 + Math.min(5.2, Math.log2(1 + node.kinship) * 1.35);
}

function screenRadius(node: SimNode, scale: number, nodeScale: number): number {
  return Math.max(1.6, baseNodeRadius(node) * nodeScale * Math.pow(scale, 0.9));
}

function layoutIsolatedRing(sim: SimRuntime): void {
  let maxRadius = 0;
  for (const node of sim.nodes) {
    if (node.clusterId === 0) continue;
    maxRadius = Math.max(maxRadius, Math.hypot(node.x, node.y));
  }
  const ringRadius = maxRadius > 0 ? maxRadius * 1.1 + 120 : 620;
  const count = Math.max(1, sim.isolated.length);
  sim.isolated.forEach((index, order) => {
    const node = sim.nodes[index];
    const ring = ringRadius + (order % 2) * 42;
    const angle = (order / count) * TAU + (order % 2) * 0.045;
    node.x = Math.cos(angle) * ring;
    node.y = Math.sin(angle) * ring * 0.94;
    node.vx = 0;
    node.vy = 0;
  });
}

function buildRuntime(data: PublicGlobalGraphResponse): SimRuntime {
  const idIndex = new Map<string, number>();
  data.nodes.forEach((node, index) => idIndex.set(node.id, index));

  const nodes: SimNode[] = data.nodes.map((node, index) => ({
    index,
    id: node.id,
    name: node.name || '待考',
    studbookId: node.studbook_id,
    gender: node.gender,
    lifeStatus: node.life_status,
    kinship: node.kinship_count,
    clusterId: node.cluster_id,
    photoUrl: node.photo_url,
    relationLabel: node.relation_label ?? null,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    labelWidth: 0,
  }));

  const links: SimLink[] = [];
  const neighbors: number[][] = nodes.map(() => []);
  for (const edge of data.edges) {
    const a = idIndex.get(edge.source);
    const b = idIndex.get(edge.target);
    if (a === undefined || b === undefined || a === b) continue;
    links.push({ a, b, relation: edge.relation });
    neighbors[a].push(b);
    neighbors[b].push(a);
  }

  const placeCluster = (members: number[], cx: number, cy: number) => {
    const spacing = 10.5;
    members.forEach((memberIndex, order) => {
      const node = nodes[memberIndex];
      const radius = spacing * Math.sqrt(order + 0.35);
      const angle = (order + 1) * GOLDEN_ANGLE;
      node.x = cx + Math.cos(angle) * radius;
      node.y = cy + Math.sin(angle) * radius * 0.92;
    });
  };

  const clusterMembers = new Map<number, number[]>();
  for (const node of nodes) {
    if (node.clusterId <= 0) continue;
    const bucket = clusterMembers.get(node.clusterId);
    if (bucket) bucket.push(node.index);
    else clusterMembers.set(node.clusterId, [node.index]);
  }
  const clusterIds = [...clusterMembers.keys()].sort((left, right) => left - right);

  clusterIds.slice(1).forEach((clusterId, order) => {
    const members = clusterMembers.get(clusterId) as number[];
    const angle = (order + 1) * GOLDEN_ANGLE;
    const radius = 330 + order * 17;
    placeCluster(members, Math.cos(angle) * radius, Math.sin(angle) * radius * 0.82);
  });
  const mainClusterId = clusterIds.length > 0 ? clusterIds[0] : -1;
  if (mainClusterId > 0) {
    placeCluster(clusterMembers.get(mainClusterId) as number[], 0, 0);
  }

  const isolated = nodes.filter((node) => node.clusterId === 0).map((node) => node.index);
  const sim: SimRuntime = {
    nodes,
    links,
    neighbors,
    visible: nodes.map((node) => node.clusterId > 0),
    isolated,
    fx: new Float64Array(nodes.length),
    fy: new Float64Array(nodes.length),
    alpha: 1,
    settled: false,
  };
  layoutIsolatedRing(sim);
  return sim;
}

function applyVisibility(sim: SimRuntime, connectedOnly: boolean, life: LifeFilter): void {
  sim.visible = sim.nodes.map((node) => {
    if (connectedOnly && node.clusterId === 0) return false;
    if (life !== 'all' && node.lifeStatus !== life) return false;
    return true;
  });
}

// Velocity-Verlet-style semi-implicit integration with strong damping: forces are
// accumulated per node, velocities are damped, then positions advance.
function simulateStep(sim: SimRuntime, params: PhysicsParams): void {
  const nodes = sim.nodes;
  const { fx, fy, visible } = sim;
  fx.fill(0);
  fy.fill(0);

  const active: number[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    if (visible[index] && nodes[index].clusterId > 0) active.push(index);
  }

  const rangeSq = REPULSION_RANGE * REPULSION_RANGE;
  for (let left = 0; left < active.length; left += 1) {
    const i = active[left];
    const ni = nodes[i];
    for (let right = left + 1; right < active.length; right += 1) {
      const j = active[right];
      const nj = nodes[j];
      const dx = nj.x - ni.x;
      const dy = nj.y - ni.y;
      const distSq = dx * dx + dy * dy;
      if (distSq > rangeSq) continue;
      const dist = Math.sqrt(distSq) || 0.01;
      const force = Math.min(9, (REPULSION_GAIN * params.repulsion) / (distSq + 320));
      const ux = (dx / dist) * force;
      const uy = (dy / dist) * force;
      fx[i] -= ux;
      fy[i] -= uy;
      fx[j] += ux;
      fy[j] += uy;
    }
  }

  for (const link of sim.links) {
    if (!visible[link.a] || !visible[link.b]) continue;
    const na = nodes[link.a];
    const nb = nodes[link.b];
    const dx = nb.x - na.x;
    const dy = nb.y - na.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
    const stretch = (dist - params.linkDistance) * SPRING_STIFFNESS;
    const ux = (dx / dist) * stretch;
    const uy = (dy / dist) * stretch;
    fx[link.a] += ux;
    fy[link.a] += uy;
    fx[link.b] -= ux;
    fy[link.b] -= uy;
  }

  const gravity = params.gravity * 0.0011;
  let maxSpeedSq = 0;
  for (const index of active) {
    const node = nodes[index];
    let vx = (node.vx + fx[index] - node.x * gravity) * TICK_FRICTION;
    let vy = (node.vy + fy[index] - node.y * gravity) * TICK_FRICTION;
    const speedSq = vx * vx + vy * vy;
    if (speedSq > MAX_SPEED * MAX_SPEED) {
      const scale = MAX_SPEED / Math.sqrt(speedSq);
      vx *= scale;
      vy *= scale;
    }
    node.vx = vx;
    node.vy = vy;
    node.x += vx;
    node.y += vy;
    if (speedSq > maxSpeedSq) maxSpeedSq = speedSq;
  }

  if (maxSpeedSq < 0.0025) {
    sim.alpha *= 0.8;
  } else {
    sim.alpha *= 0.984;
  }
}

// Settle the force layout synchronously before the first paint so the opening
// frame already shows final positions: no zoom-out/zoom-in "dizzy" animation.
// The time budget only guards very large graphs on slow devices; the remaining
// motion then finishes in the animation loop without any camera re-fit.
function presettle(sim: SimRuntime, params: PhysicsParams, maxTicks = 320, budgetMs = 420): void {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let ticks = 0;
  while (sim.alpha > ALPHA_STOP && ticks < maxTicks) {
    simulateStep(sim, params);
    ticks += 1;
    if ((ticks & 15) === 0) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - startedAt > budgetMs) break;
    }
  }
  sim.settled = sim.alpha <= ALPHA_STOP;
  layoutIsolatedRing(sim);
}

interface SceneArgs {
  canvas: HTMLCanvasElement;
  sim: SimRuntime;
  cam: Camera;
  view: ViewSettings;
  hoverIndex: number;
  selectedIndex: number;
  matches: Set<number> | null;
}

function drawScene(args: SceneArgs): void {
  const { canvas, sim, cam, view, hoverIndex, selectedIndex, matches } = args;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width <= 0 || height <= 0) return;
  const dpr = Math.min(2.5, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const scale = cam.scale;
  const originX = width / 2 - cam.x * scale;
  const originY = height / 2 - cam.y * scale;
  const nodes = sim.nodes;
  const visible = sim.visible;

  const hoverActive = hoverIndex >= 0 && hoverIndex < nodes.length && visible[hoverIndex];
  let hoverSet: Set<number> | null = null;
  if (hoverActive) {
    hoverSet = new Set(sim.neighbors[hoverIndex]);
    hoverSet.add(hoverIndex);
  }

  for (const link of sim.links) {
    if (!visible[link.a] || !visible[link.b]) continue;
    const na = nodes[link.a];
    const nb = nodes[link.b];
    const ax = na.x * scale + originX;
    const ay = na.y * scale + originY;
    const bx = nb.x * scale + originX;
    const by = nb.y * scale + originY;
    if ((ax < -24 && bx < -24) || (ax > width + 24 && bx > width + 24)
      || (ay < -24 && by < -24) || (ay > height + 24 && by > height + 24)) continue;
    const touchesHover = hoverActive && (link.a === hoverIndex || link.b === hoverIndex);
    if (hoverActive && !touchesHover) {
      ctx.strokeStyle = `rgba(126,122,100,${(view.linkAlpha * 0.12).toFixed(3)})`;
      ctx.lineWidth = 1;
    } else if (touchesHover) {
      ctx.strokeStyle = `rgba(79,96,57,${Math.min(0.95, view.linkAlpha * 2.1 + 0.18).toFixed(3)})`;
      ctx.lineWidth = 1.5;
    } else {
      ctx.strokeStyle = `rgba(118,118,94,${view.linkAlpha.toFixed(3)})`;
      ctx.lineWidth = 1;
    }
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }

  const candidates: Array<{ index: number; score: number; sx: number; sy: number; r: number }> = [];
  for (let index = 0; index < nodes.length; index += 1) {
    if (!visible[index]) continue;
    const node = nodes[index];
    const sx = node.x * scale + originX;
    const sy = node.y * scale + originY;
    const r = screenRadius(node, scale, view.nodeScale);
    if (sx < -r - 30 || sy < -r - 24 || sx > width + r + 30 || sy > height + r + 18) continue;
    const inHover = !hoverActive || (hoverSet as Set<number>).has(index);
    const color = colorForNode(node, view.colorMode);

    if (node.kinship >= 10) {
      ctx.globalAlpha = inHover ? 0.11 : 0.03;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(sx, sy, r * 2.4, 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = inHover ? 1 : 0.14;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = inHover ? 0.85 : 0.12;
    ctx.strokeStyle = 'rgba(248,250,252,0.9)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.globalAlpha = 1;

    if (matches !== null && matches.has(index)) {
      ctx.strokeStyle = 'rgba(181,123,56,0.95)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(sx, sy, r + 4.5, 0, TAU);
      ctx.stroke();
    }
    if (index === hoverIndex && hoverActive) {
      ctx.strokeStyle = 'rgba(36,76,110,0.95)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(sx, sy, r + 3.2, 0, TAU);
      ctx.stroke();
    }
    if (index === selectedIndex) {
      ctx.strokeStyle = 'rgba(20,33,46,0.9)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(sx, sy, r + 5.5, 0, TAU);
      ctx.stroke();
    }

    const hubWeight = 0.5 + Math.log2(1 + node.kinship) * 0.24;
    let score = scale * hubWeight;
    if (index === selectedIndex) score += 100;
    else if (index === hoverIndex) score += 90;
    candidates.push({ index, score, sx, sy, r });
  }

  candidates.sort((left, right) => right.score - left.score);
  ctx.font = '600 11px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const placed: Array<[number, number, number, number]> = [];
  for (const candidate of candidates) {
    const forced = candidate.index === hoverIndex || candidate.index === selectedIndex;
    if (!forced && candidate.score < view.labelThreshold) continue;
    if (placed.length > 140) break;
    const node = nodes[candidate.index];
    if (node.labelWidth <= 0) node.labelWidth = ctx.measureText(node.name).width;
    const halfWidth = node.labelWidth / 2;
    const labelX = candidate.sx;
    const labelY = candidate.sy + candidate.r + 4;
    if (labelX < 10 || labelX > width - 10 || labelY < 2 || labelY > height - 18) continue;
    const x1 = labelX - halfWidth - 2;
    const x2 = labelX + halfWidth + 2;
    const y1 = labelY - 1;
    const y2 = labelY + 14;
    let collides = false;
    for (const rect of placed) {
      if (x1 < rect[2] && rect[0] < x2 && y1 < rect[3] && rect[1] < y2) {
        collides = true;
        break;
      }
    }
    if (collides) continue;
    placed.push([x1, y1, x2, y2]);
    const inHover = !hoverActive || (hoverSet as Set<number>).has(candidate.index);
    const fade = forced ? 1 : Math.min(0.95, 0.3 + Math.max(0, candidate.score - view.labelThreshold) * 1.8);
    ctx.globalAlpha = fade * (inHover ? 1 : 0.12);
    ctx.strokeStyle = 'rgba(244,247,250,0.94)';
    ctx.lineWidth = 3;
    ctx.strokeText(node.name, labelX, labelY);
    ctx.fillStyle = 'rgba(20,33,46,0.95)';
    ctx.fillText(node.name, labelX, labelY);
    ctx.globalAlpha = 1;
  }
}

const PanelSection: React.FC<{
  title: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}> = ({ title, open, onToggle, children }) => (
  <div className="border-t border-[#DCE4EC] first:border-t-0">
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="flex w-full items-center justify-between px-4 py-2.5 text-[12px] font-semibold tracking-[0.08em] text-[#244C6E] transition-colors hover:text-[#14212E]"
    >
      <span>{title}</span>
      <ChevronDown size={14} className={`text-[#6B7D8F] transition-transform ${open ? '' : '-rotate-90'}`} />
    </button>
    {open && <div className="flex flex-col gap-2.5 px-4 pb-3.5 pt-0.5">{children}</div>}
  </div>
);

const SliderRow: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}> = ({ label, value, min, max, step, display, onChange }) => (
  <label className="flex flex-col gap-1">
    <span className="flex items-center justify-between text-[11.5px] text-[#3B4D5E]">
      <span>{label}</span>
      <em className="not-italic text-[10.5px] text-[#6B7D8F]">{display}</em>
    </span>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
      className="h-1.5 w-full cursor-pointer accent-[#244C6E]"
    />
  </label>
);

const pillClass = (active: boolean) =>
  `rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
    active
      ? 'border-[#244C6E] bg-[#244C6E] text-[#F8FAFC]'
      : 'border-[#C8D5E2] bg-white/75 text-[#3B4D5E] hover:border-[#4E789B]'
  }`;

const NodePhoto: React.FC<{ node: PublicGlobalGraphNode; compact?: boolean }> = ({ node, compact = false }) => {
  const [broken, setBroken] = useState(false);
  const boxClass = compact ? 'h-10 w-10' : 'h-14 w-14';
  const roundedClass = compact ? 'rounded-lg' : 'rounded-xl';
  if (!node.photo_url || broken) {
    return (
      <div className={`flex ${boxClass} shrink-0 items-center justify-center ${roundedClass} bg-[#E9EFF5] text-[#4E789B]`}>
        <Sprout size={compact ? 17 : 22} strokeWidth={1.5} />
      </div>
    );
  }
  return (
    <img
      src={publicMediaUrl(node.photo_url)}
      alt={`${node.name} 的照片`}
      loading="lazy"
      onError={() => setBroken(true)}
      className={`${boxClass} shrink-0 ${roundedClass} object-cover`}
    />
  );
};

export interface FamilyStarGraphProps {
  data: PublicGlobalGraphResponse;
  /** `global` is the whole-library star map, `embed` is the per-panda kinship network. */
  variant?: 'global' | 'embed';
  /** Exact archive id used to pre-select and center a node (never a name match). */
  focusId?: string | null;
  /** Overrides the default stage sizing classes. */
  stageClassName?: string;
  onNavigate?: (id: string) => void;
}

const RELATION_CLUSTER_LEGEND: Array<[number, string]> = [
  [1, '当前个体'],
  [2, '父母'],
  [3, '同胞'],
  [4, '子女'],
  [5, '祖父母'],
];

export const FamilyStarGraph: React.FC<FamilyStarGraphProps> = ({
  data,
  variant = 'global',
  focusId = null,
  stageClassName,
  onNavigate,
}) => {
  const isEmbed = variant === 'embed';
  const defaultLinkAlpha = isEmbed ? EMBED_LINK_ALPHA_DEFAULT : LINK_ALPHA_DEFAULT;
  const defaultNodeScale = isEmbed ? 1.35 : 1;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<SimRuntime | null>(null);
  const camRef = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const tweenRef = useRef<CameraTween | null>(null);
  const dirtyRef = useRef(true);
  const rafRef = useRef(0);
  const hoverRef = useRef(-1);
  const selectedRef = useRef(-1);
  const matchRef = useRef<Set<number> | null>(null);
  const settingsRef = useRef<ViewSettings>({
    colorMode: 'cluster',
    nodeScale: defaultNodeScale,
    linkAlpha: defaultLinkAlpha,
    labelThreshold: LABEL_THRESHOLD_DEFAULT,
  });
  const physicsRef = useRef<PhysicsParams>({ repulsion: 1, linkDistance: 38, gravity: 1 });
  const pointersRef = useRef<Map<number, PointerSpot>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const pendingFocusRef = useRef<number | null>(null);
  const visibilityReadyRef = useRef(false);

  const [query, setQuery] = useState('');
  const [showConnectedOnly, setShowConnectedOnly] = useState(true);
  const [lifeFilter, setLifeFilter] = useState<LifeFilter>('all');
  const [colorMode, setColorMode] = useState<ColorMode>('cluster');
  const [nodeScale, setNodeScale] = useState(defaultNodeScale);
  const [linkAlpha, setLinkAlpha] = useState(defaultLinkAlpha);
  const [labelThreshold, setLabelThreshold] = useState(LABEL_THRESHOLD_DEFAULT);
  const [repulsion, setRepulsion] = useState(1);
  const [linkDistance, setLinkDistance] = useState(38);
  const [gravity, setGravity] = useState(1);
  const [panelOpen, setPanelOpen] = useState<boolean>(() => {
    if (isEmbed) return false;
    return typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true;
  });
  const [sections, setSections] = useState({
    filter: true,
    color: true,
    appearance: true,
    force: true,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoverCard, setHoverCard] = useState<{ index: number; x: number; y: number } | null>(null);

  settingsRef.current = { colorMode, nodeScale, linkAlpha, labelThreshold };
  physicsRef.current = { repulsion, linkDistance, gravity };

  const frameRef = useRef<(now: number) => void>(() => undefined);
  const ensureLoop = useCallback(() => {
    if (rafRef.current !== 0) return;
    rafRef.current = requestAnimationFrame((now) => frameRef.current(now));
  }, []);

  const fitCameraTarget = useCallback((): Camera | null => {
    const sim = simRef.current;
    const canvas = canvasRef.current;
    if (!sim || !canvas) return null;
    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    sim.nodes.forEach((node, index) => {
      if (!sim.visible[index]) return;
      minX = Math.min(minX, node.x);
      maxX = Math.max(maxX, node.x);
      minY = Math.min(minY, node.y);
      maxY = Math.max(maxY, node.y);
    });
    if (!Number.isFinite(minX)) return null;
    const boxWidth = Math.max(24, maxX - minX);
    const boxHeight = Math.max(24, maxY - minY);
    const scale = clamp(
      Math.min((width - 96) / boxWidth, (height - 128) / boxHeight),
      MIN_ZOOM,
      MAX_ZOOM,
    );
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale };
  }, []);

  const tweenCamera = useCallback(
    (target: Camera, duration: number) => {
      tweenRef.current = {
        from: { ...camRef.current },
        to: target,
        startedAt: performance.now(),
        duration,
      };
      ensureLoop();
    },
    [ensureLoop],
  );

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    ensureLoop();
  }, [ensureLoop]);

  const wake = useCallback(
    (heat: number) => {
      const sim = simRef.current;
      if (!sim) return;
      sim.alpha = Math.max(sim.alpha, heat);
      sim.settled = false;
      ensureLoop();
    },
    [ensureLoop],
  );

  frameRef.current = (now: number) => {
    rafRef.current = 0;
    const sim = simRef.current;
    const canvas = canvasRef.current;
    if (!sim || !canvas) return;
    let keepRunning = false;

    const tween = tweenRef.current;
    if (tween) {
      const progress = tween.duration > 0
        ? clamp((now - tween.startedAt) / tween.duration, 0, 1)
        : 1;
      const eased = 1 - Math.pow(1 - progress, 3);
      camRef.current = {
        x: tween.from.x + (tween.to.x - tween.from.x) * eased,
        y: tween.from.y + (tween.to.y - tween.from.y) * eased,
        scale: tween.from.scale + (tween.to.scale - tween.from.scale) * eased,
      };
      if (progress >= 1) {
        camRef.current = { ...tween.to };
        tweenRef.current = null;
      }
      keepRunning = true;
    }

    if (sim.alpha > ALPHA_STOP) {
      simulateStep(sim, physicsRef.current);
      keepRunning = true;
    }

    if (keepRunning || dirtyRef.current) {
      drawScene({
        canvas,
        sim,
        cam: camRef.current,
        view: settingsRef.current,
        hoverIndex: hoverRef.current,
        selectedIndex: selectedRef.current,
        matches: matchRef.current,
      });
      dirtyRef.current = false;
    }
    if (keepRunning) ensureLoop();
  };

  const fitView = useCallback(
    (animated: boolean) => {
      const target = fitCameraTarget();
      if (!target) return;
      if (animated) {
        tweenCamera(target, 520);
      } else {
        tweenRef.current = null;
        camRef.current = target;
        markDirty();
      }
    },
    [fitCameraTarget, markDirty, tweenCamera],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      const cam = camRef.current;
      const scale = clamp(cam.scale * factor, MIN_ZOOM, MAX_ZOOM);
      if (scale === cam.scale) return;
      tweenRef.current = null;
      camRef.current = { ...cam, scale };
      markDirty();
    },
    [markDirty],
  );

  const focusNode = useCallback(
    (index: number, select: boolean) => {
      const sim = simRef.current;
      if (!sim || index < 0 || index >= sim.nodes.length) return;
      const node = sim.nodes[index];
      const scale = clamp(Math.max(camRef.current.scale, 0.95), MIN_ZOOM, MAX_ZOOM);
      tweenCamera({ x: node.x, y: node.y, scale }, 460);
      if (select) {
        selectedRef.current = index;
        setSelectedId(node.id);
      }
    },
    [tweenCamera],
  );

  const hitTestAt = useCallback((px: number, py: number): number => {
    const sim = simRef.current;
    const canvas = canvasRef.current;
    if (!sim || !canvas) return -1;
    const cam = camRef.current;
    const scale = cam.scale;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const originX = width / 2 - cam.x * scale;
    const originY = height / 2 - cam.y * scale;
    const nodeScale = settingsRef.current.nodeScale;
    let best = -1;
    let bestDistance = Infinity;
    for (let index = sim.nodes.length - 1; index >= 0; index -= 1) {
      if (!sim.visible[index]) continue;
      const node = sim.nodes[index];
      const nx = node.x * scale + originX;
      const ny = node.y * scale + originY;
      const radius = screenRadius(node, scale, nodeScale) + 7;
      const dx = px - nx;
      const dy = py - ny;
      const distSq = dx * dx + dy * dy;
      if (distSq < radius * radius && distSq < bestDistance) {
        best = index;
        bestDistance = distSq;
      }
    }
    return best;
  }, []);

  // Camera that keeps the focused panda exactly in the middle while still
  // framing every visible relative of the embedded kinship network.
  const cameraCenteredOn = useCallback((node: SimNode): Camera | null => {
    const sim = simRef.current;
    const canvas = canvasRef.current;
    if (!sim || !canvas) return null;
    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    let maxDx = 0;
    let maxDy = 0;
    sim.nodes.forEach((item, index) => {
      if (!sim.visible[index]) return;
      maxDx = Math.max(maxDx, Math.abs(item.x - node.x));
      maxDy = Math.max(maxDy, Math.abs(item.y - node.y));
    });
    const scale = clamp(
      Math.min(
        (width / 2 - 56) / Math.max(24, maxDx),
        (height / 2 - 72) / Math.max(24, maxDy),
      ),
      MIN_ZOOM,
      1.6,
    );
    return { x: node.x, y: node.y, scale };
  }, []);

  useEffect(() => {
    const sim = buildRuntime(data);
    // Positions are fully pre-computed before the first paint, so the opening
    // frame is already settled and the camera never has to re-fit mid-animation.
    presettle(sim, physicsRef.current);
    simRef.current = sim;
    hoverRef.current = -1;
    setHoverCard(null);
    selectedRef.current = -1;
    setSelectedId(null);
    const fit = fitCameraTarget();
    const focusIndex = focusId
      ? sim.nodes.findIndex((node) => node.id === focusId)
      : -1;
    if (focusIndex >= 0) {
      const node = sim.nodes[focusIndex];
      selectedRef.current = focusIndex;
      setSelectedId(node.id);
      if (isEmbed) {
        camRef.current = cameraCenteredOn(node)
          ?? fit
          ?? { x: node.x, y: node.y, scale: 1 };
      } else {
        camRef.current = {
          x: node.x,
          y: node.y,
          scale: clamp(Math.max(fit?.scale ?? 0.85, 0.85), MIN_ZOOM, MAX_ZOOM),
        };
      }
    } else if (fit) {
      camRef.current = fit;
    }
    markDirty();
    return () => {
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      simRef.current = null;
    };
  }, [data, cameraCenteredOn, fitCameraTarget, markDirty, focusId, isEmbed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => markDirty());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [markDirty]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const cam = camRef.current;
      const rect = canvas.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const factor = Math.exp(-event.deltaY * 0.0014);
      const nextScale = clamp(cam.scale * factor, MIN_ZOOM, MAX_ZOOM);
      if (nextScale === cam.scale) return;
      const worldX = cam.x + (px - rect.width / 2) / cam.scale;
      const worldY = cam.y + (py - rect.height / 2) / cam.scale;
      tweenRef.current = null;
      camRef.current = {
        x: worldX - (px - rect.width / 2) / nextScale,
        y: worldY - (py - rect.height / 2) / nextScale,
        scale: nextScale,
      };
      setHoverCard(null);
      markDirty();
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [markDirty]);

  useEffect(() => {
    const sim = simRef.current;
    if (!sim) return;
    if (!visibilityReadyRef.current) {
      visibilityReadyRef.current = true;
      return;
    }
    applyVisibility(sim, showConnectedOnly, lifeFilter);
    layoutIsolatedRing(sim);
    hoverRef.current = -1;
    setHoverCard(null);
    wake(0.6);
    fitView(true);
  }, [showConnectedOnly, lifeFilter, fitView, wake]);

  const matches = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return null;
    const hits = new Set<number>();
    data.nodes.forEach((node, index) => {
      const studbook = (node.studbook_id || '').toLowerCase();
      if (node.name.toLowerCase().includes(keyword) || studbook.includes(keyword)
        || node.id === query.trim()) {
        hits.add(index);
      }
    });
    return hits;
  }, [query, data.nodes]);

  useEffect(() => {
    matchRef.current = matches;
    if (matches && matches.size === 1 && simRef.current) {
      const [index] = matches;
      const node = simRef.current.nodes[index];
      const scale = clamp(Math.max(camRef.current.scale, 0.9), MIN_ZOOM, MAX_ZOOM);
      tweenCamera({ x: node.x, y: node.y, scale }, 460);
    }
    markDirty();
  }, [matches, tweenCamera, markDirty]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null || !simRef.current) return;
    pendingFocusRef.current = null;
    focusNode(pending, true);
  }, [lifeFilter, showConnectedOnly, focusNode]);

  const startPinch = (rect: DOMRect) => {
    const ids = [...pointersRef.current.keys()].slice(0, 2) as [number, number];
    const first = pointersRef.current.get(ids[0]);
    const second = pointersRef.current.get(ids[1]);
    if (!first || !second) return;
    setHoverCard(null);
    const distance = Math.hypot(second.x - first.x, second.y - first.y) || 1;
    const midX = (first.x + second.x) / 2;
    const midY = (first.y + second.y) / 2;
    const cam = camRef.current;
    pinchRef.current = {
      ids,
      startDist: distance,
      cam: { ...cam },
      midWorldX: cam.x + (midX - rect.width / 2) / cam.scale,
      midWorldY: cam.y + (midY - rect.height / 2) / cam.scale,
    };
    dragRef.current = null;
  };

  const updatePinch = (rect: DOMRect) => {
    const pinch = pinchRef.current;
    if (!pinch) return;
    const first = pointersRef.current.get(pinch.ids[0]);
    const second = pointersRef.current.get(pinch.ids[1]);
    if (!first || !second) return;
    const distance = Math.hypot(second.x - first.x, second.y - first.y) || 1;
    const midX = (first.x + second.x) / 2;
    const midY = (first.y + second.y) / 2;
    const scale = clamp(pinch.cam.scale * (distance / pinch.startDist), MIN_ZOOM, MAX_ZOOM);
    camRef.current = {
      scale,
      x: pinch.midWorldX - (midX - rect.width / 2) / scale,
      y: pinch.midWorldY - (midY - rect.height / 2) / scale,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !simRef.current) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    pointersRef.current.set(event.pointerId, { x: px, y: py });
    canvas.setPointerCapture(event.pointerId);
    tweenRef.current = null;
    if (pointersRef.current.size === 2) {
      startPinch(rect);
      markDirty();
      return;
    }
    if (pointersRef.current.size > 2) return;
    const hit = hitTestAt(px, py);
    const drag: DragState = {
      mode: hit >= 0 ? 'node' : 'pan',
      pointerId: event.pointerId,
      startX: px,
      startY: py,
      lastX: px,
      lastY: py,
      moved: false,
      nodeIndex: hit,
      grabWorldX: 0,
      grabWorldY: 0,
    };
    if (hit >= 0) {
      const cam = camRef.current;
      const node = simRef.current.nodes[hit];
      drag.grabWorldX = node.x - (cam.x + (px - rect.width / 2) / cam.scale);
      drag.grabWorldY = node.y - (cam.y + (py - rect.height / 2) / cam.scale);
      hoverRef.current = hit;
    }
    dragRef.current = drag;
    markDirty();
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const sim = simRef.current;
    if (!canvas || !sim) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: px, y: py });
    }
    if (pointersRef.current.size >= 2 && pinchRef.current) {
      updatePinch(rect);
      markDirty();
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      const hit = hitTestAt(px, py);
      if (hit !== hoverRef.current) {
        hoverRef.current = hit;
        if (hit >= 0) {
          const cardWidth = 246;
          const cardHeight = 116;
          const flipX = px + 18 + cardWidth > rect.width;
          const x = clamp(flipX ? px - cardWidth - 18 : px + 18, 8, Math.max(8, rect.width - cardWidth - 8));
          const y = clamp(py + 18, 8, Math.max(8, rect.height - cardHeight - 8));
          setHoverCard({ index: hit, x, y });
        } else {
          setHoverCard(null);
        }
        markDirty();
      }
      canvas.style.cursor = hit >= 0 ? 'pointer' : 'grab';
      return;
    }
    const dx = px - drag.lastX;
    const dy = py - drag.lastY;
    if (Math.abs(px - drag.startX) + Math.abs(py - drag.startY) > 5) {
      if (!drag.moved) setHoverCard(null);
      drag.moved = true;
    }
    drag.lastX = px;
    drag.lastY = py;
    if (drag.mode === 'pan') {
      const cam = camRef.current;
      camRef.current = { ...cam, x: cam.x - dx / cam.scale, y: cam.y - dy / cam.scale };
      canvas.style.cursor = 'grabbing';
    } else if (drag.mode === 'node' && drag.nodeIndex >= 0) {
      const cam = camRef.current;
      const node = sim.nodes[drag.nodeIndex];
      node.x = cam.x + (px - rect.width / 2) / cam.scale + drag.grabWorldX;
      node.y = cam.y + (py - rect.height / 2) / cam.scale + drag.grabWorldY;
      node.vx = 0;
      node.vy = 0;
      wake(0.3);
    }
    markDirty();
  };

  const navigateToNode = useCallback((id: string) => {
    if (!id) return;
    if (onNavigate) {
      onNavigate(id);
      return;
    }
    window.location.hash = `#/panda/${encodeURIComponent(id)}`;
  }, [onNavigate]);

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pinchRef.current) {
      if (pointersRef.current.size < 2) {
        pinchRef.current = null;
        dragRef.current = null;
        if (pointersRef.current.size === 1) {
          const [pointerId] = [...pointersRef.current.keys()];
          const spot = pointersRef.current.get(pointerId);
          if (spot) {
            dragRef.current = {
              mode: 'pan',
              pointerId,
              startX: spot.x,
              startY: spot.y,
              lastX: spot.x,
              lastY: spot.y,
              moved: true,
              nodeIndex: -1,
              grabWorldX: 0,
              grabWorldY: 0,
            };
          }
        }
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      dragRef.current = null;
      return;
    }
    dragRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = 'grab';
    const sim = simRef.current;
    if (!drag.moved) {
      if (drag.mode === 'node' && drag.nodeIndex >= 0 && sim) {
        const nodeId = sim.nodes[drag.nodeIndex].id;
        if (isEmbed) {
          if (!focusId || nodeId !== focusId) {
            navigateToNode(nodeId);
          } else {
            selectedRef.current = drag.nodeIndex;
            setSelectedId(nodeId);
          }
        } else {
          selectedRef.current = drag.nodeIndex;
          setSelectedId(nodeId);
        }
      } else if (drag.mode === 'pan') {
        selectedRef.current = -1;
        setSelectedId(null);
      }
    } else if (drag.mode === 'node') {
      wake(0.28);
    }
    markDirty();
  };

  const handlePointerLeave = () => {
    if (dragRef.current || pointersRef.current.size > 0) return;
    setHoverCard(null);
    if (hoverRef.current !== -1) {
      hoverRef.current = -1;
      markDirty();
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomBy(1.25);
    } else if (event.key === '-') {
      event.preventDefault();
      zoomBy(0.8);
    } else if (event.key === '0') {
      event.preventDefault();
      fitView(true);
    }
  };

  const selectedNode = useMemo(
    () => (selectedId ? data.nodes.find((node) => node.id === selectedId) ?? null : null),
    [selectedId, data.nodes],
  );

  const relatives = useMemo(() => {
    if (!selectedNode) return [];
    const byId = new Map(data.nodes.map((node) => [node.id, node]));
    const seen = new Set<string>();
    const output: Array<{ id: string; name: string; role: string }> = [];
    for (const edge of data.edges) {
      let otherId: string | null = null;
      let role = edge.role;
      if (edge.source === selectedNode.id) {
        otherId = edge.target;
      } else if (edge.target === selectedNode.id) {
        otherId = edge.source;
        role = edge.relation === 'parent' ? '子女'
          : edge.relation === 'child' ? '父母' : edge.role;
      }
      if (!otherId || seen.has(otherId)) continue;
      seen.add(otherId);
      const other = byId.get(otherId);
      output.push({ id: otherId, name: other?.name || '待考', role });
    }
    return output;
  }, [selectedNode, data.edges, data.nodes]);

  const legend = useMemo(() => {
    if (colorMode === 'life') {
      return [
        { label: '在世', color: LIFE_COLORS.living },
        { label: '已故', color: LIFE_COLORS.deceased },
        { label: '状态待考', color: LIFE_COLORS.unknown },
      ];
    }
    if (colorMode === 'gender') {
      return [
        { label: '雌性', color: GENDER_COLORS['雌性'] },
        { label: '雄性', color: GENDER_COLORS['雄性'] },
        { label: '待考', color: GENDER_UNKNOWN },
      ];
    }
    if (isEmbed) {
      return RELATION_CLUSTER_LEGEND.map(([clusterId, label]) => ({
        label,
        color: clusterColor(clusterId),
      }));
    }
    const top = data.stats.top_clusters.map((cluster) => ({
      label: `家族 ${cluster.cluster_id} · ${cluster.hub_name || '待考'}`,
      color: clusterColor(cluster.cluster_id),
    }));
    return [
      ...top,
      { label: '其他家族', color: CLUSTER_OVERFLOW_COLOR },
      { label: '未关联', color: ISOLATED_COLOR },
    ];
  }, [colorMode, data.stats.top_clusters, isEmbed]);

  const handleRelativeClick = (relativeId: string) => {
    const index = data.nodes.findIndex((node) => node.id === relativeId);
    if (index < 0) return;
    const node = data.nodes[index];
    if (lifeFilter !== 'all' && node.life_status !== lifeFilter) {
      pendingFocusRef.current = index;
      setLifeFilter('all');
      return;
    }
    focusNode(index, true);
  };

  const toggleSection = (key: keyof typeof sections) => {
    setSections((current) => ({ ...current, [key]: !current[key] }));
  };

  const hoveredNode = hoverCard ? data.nodes[hoverCard.index] ?? null : null;

  return (
    <section
      className={stageClassName ?? (isEmbed ? EMBED_STAGE_CLASS : STAGE_CLASS)}
      style={STAGE_BACKDROP}
      aria-label={isEmbed ? `${data.nodes[0]?.name || ''} 的家族关系星图` : '全站大熊猫家族关系星图'}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 z-0 h-full w-full touch-none select-none"
        role="application"
        tabIndex={0}
        aria-label={isEmbed
          ? `家族关系星图，共 ${data.stats.total_nodes} 位亲属；拖拽平移，滚轮缩放，点击亲属头像区域查看档案`
          : `全站家族星图，共 ${data.stats.total_nodes} 只大熊猫、${data.stats.total_edges} 条亲缘关系；拖拽平移，滚轮缩放，点击节点查看档案`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={() => fitView(true)}
        onKeyDown={handleKeyDown}
      />

      {!isEmbed && (
        <div className="pointer-events-none absolute left-3 top-3 z-10 max-w-[calc(100%-128px)] rounded-full border border-[#C8D5E2] bg-[rgba(255,255,255,0.88)] px-3.5 py-1.5 text-[11px] leading-[1.55] font-medium text-[#14212E] shadow-sm backdrop-blur">
          <span className="whitespace-nowrap">已收录 <b className="font-semibold">{data.stats.total_nodes}</b> 只大熊猫</span>
          {' · '}
          <span className="whitespace-nowrap"><b className="font-semibold">{data.stats.connected_nodes}</b> 只已关联血缘</span>
          {' · '}
          <span className="whitespace-nowrap"><b className="font-semibold">{data.stats.total_edges}</b> 条亲缘关系</span>
        </div>
      )}

      {isEmbed && (
        <div className="pointer-events-none absolute left-3 top-3 z-10 max-w-[calc(100%-136px)] truncate rounded-full border border-[#C8D5E2] bg-[rgba(255,255,255,0.88)] px-3.5 py-1.5 text-[11px] font-medium text-[#14212E] shadow-sm backdrop-blur">
          以 <b className="font-semibold">{data.nodes[0]?.name || '当前个体'}</b> 为中心 ·{' '}
          <b className="font-semibold">{data.stats.total_nodes - 1}</b> 位亲属
        </div>
      )}

      <div className={`absolute left-3 z-10 flex flex-col gap-1 rounded-xl border border-[#C8D5E2] bg-[rgba(255,255,255,0.88)] p-1 shadow-sm backdrop-blur ${isEmbed ? 'top-[52px]' : 'top-[52px] max-lg:top-[64px]'}`}>
        <button
          type="button"
          aria-label="放大"
          title="放大"
          onClick={() => zoomBy(1.25)}
          className="flex h-6 w-6 items-center justify-center rounded-lg text-[#244C6E] transition-colors hover:bg-[#E4EDF5]"
        >
          <Plus size={13} />
        </button>
        <button
          type="button"
          aria-label="缩小"
          title="缩小"
          onClick={() => zoomBy(0.8)}
          className="flex h-6 w-6 items-center justify-center rounded-lg text-[#244C6E] transition-colors hover:bg-[#E4EDF5]"
        >
          <Minus size={13} />
        </button>
        <button
          type="button"
          aria-label="重置视角"
          title="重置视角（双击画布同样生效）"
          onClick={() => {
            setHoverCard(null);
            fitView(true);
          }}
          className="flex h-6 w-6 items-center justify-center rounded-lg text-[#244C6E] transition-colors hover:bg-[#E4EDF5]"
        >
          <Maximize2 size={12} />
        </button>
      </div>

      {!panelOpen && (
        <button
          type="button"
          onClick={() => setPanelOpen(true)}
          className="absolute right-3 top-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[#C8D5E2] bg-[rgba(255,255,255,0.92)] px-3 py-1.5 text-[11.5px] font-semibold text-[#244C6E] shadow-sm backdrop-blur transition-colors hover:border-[#4E789B]"
        >
          <SlidersHorizontal size={13} />
          图谱设置
        </button>
      )}

      {panelOpen && (
        <div className="absolute right-3 top-3 z-20 flex max-h-[calc(100%-24px)] w-[286px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-2xl border border-[#DCE4EC] bg-[rgba(255,255,255,0.95)] shadow-[0_18px_45px_rgba(20,33,46,0.16)] backdrop-blur-md">
          <div className="flex items-center justify-between border-b border-[#DCE4EC] px-4 py-2.5">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold tracking-[0.06em] text-[#14212E]">
              <SlidersHorizontal size={13} className="text-[#244C6E]" />
              图谱设置
            </span>
            <button
              type="button"
              aria-label="收起图谱设置"
              onClick={() => setPanelOpen(false)}
              className="rounded-full p-1 text-[#6B7D8F] transition-colors hover:bg-[#E9EFF5]"
            >
              <X size={13} />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto">
            <PanelSection title="筛选" open={sections.filter} onToggle={() => toggleSection('filter')}>
              {!isEmbed && (
                <>
                  <div className="relative">
                    <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#6B7D8F]" />
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="搜索熊猫名 / 谱系号…"
                      aria-label="搜索熊猫名或谱系号"
                      className="w-full rounded-lg border border-[#C8D5E2] bg-white/80 py-1.5 pl-7 pr-7 text-[12px] text-[#14212E] outline-none transition-colors placeholder:text-[#8A9BAC] focus:border-[#244C6E]"
                    />
                    {query.length > 0 && (
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => setQuery('')}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-[#6B7D8F] transition-colors hover:bg-[#E9EFF5]"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  {matches !== null && (
                    <p className="text-[10.5px] text-[#6B7D8F]" role="status">
                      {matches.size === 0
                        ? '没有匹配的熊猫'
                        : matches.size === 1
                          ? '已定位到唯一匹配'
                          : `找到 ${matches.size} 只匹配的熊猫`}
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] text-[#3B4D5E]">仅显示有亲缘关系</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={showConnectedOnly}
                      aria-label="仅显示有亲缘关系"
                      onClick={() => setShowConnectedOnly((current) => !current)}
                      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                        showConnectedOnly ? 'bg-[#244C6E]' : 'bg-[#CBD7E3]'
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
                          showConnectedOnly ? 'left-[18px]' : 'left-0.5'
                        }`}
                      />
                    </button>
                  </div>
                </>
              )}
              <div className="flex flex-wrap gap-1.5">
                {([
                  ['all', '全部'],
                  ['living', '在世'],
                  ['deceased', '已故'],
                  ['unknown', '状态待考'],
                ] as Array<[LifeFilter, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={lifeFilter === value}
                    onClick={() => setLifeFilter(value)}
                    className={pillClass(lifeFilter === value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </PanelSection>

            <PanelSection title="颜色组" open={sections.color} onToggle={() => toggleSection('color')}>
              <div role="radiogroup" aria-label="节点配色方式" className="flex flex-col gap-0.5">
                {([
                  ['cluster', isEmbed ? '按亲缘关系（当前 / 父母 / 同胞 / 子女 / 祖父母）' : '按血缘簇（Top 8 家族配色）'],
                  ['life', '按生命状态（在世青绿 / 已故暖金 / 待考灰蓝）'],
                  ['gender', '按性别'],
                ] as Array<[ColorMode, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={colorMode === value}
                    onClick={() => setColorMode(value)}
                    className="flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left text-[11.5px] text-[#3B4D5E] transition-colors hover:bg-[#E9EFF5]"
                  >
                    <span
                      className={`h-3 w-3 shrink-0 rounded-full border ${
                        colorMode === value
                          ? 'border-[#244C6E] bg-[#244C6E] shadow-[inset_0_0_0_2.5px_#F8FAFC]'
                          : 'border-[#9FB0C0] bg-white/75'
                      }`}
                    />
                    {label}
                  </button>
                ))}
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1.5">
                {legend.map((item) => (
                  <span key={item.label} className="inline-flex items-center gap-1 text-[10.5px] text-[#6B7D8F]">
                    <i className="h-2 w-2 rounded-full" style={{ background: item.color }} />
                    {item.label}
                  </span>
                ))}
              </div>
            </PanelSection>

            <PanelSection title="外观" open={sections.appearance} onToggle={() => toggleSection('appearance')}>
              <SliderRow
                label="节点大小"
                value={nodeScale}
                min={0.5}
                max={2}
                step={0.05}
                display={`${nodeScale.toFixed(2)}×`}
                onChange={(value) => setNodeScale(value)}
              />
              <SliderRow
                label="连线透明度"
                value={linkAlpha}
                min={0.05}
                max={0.9}
                step={0.01}
                display={`${Math.round(linkAlpha * 100)}%`}
                onChange={(value) => setLinkAlpha(value)}
              />
              <SliderRow
                label="文字标签显示阈值"
                value={labelThreshold}
                min={0.08}
                max={1.2}
                step={0.02}
                display={labelThreshold.toFixed(2)}
                onChange={(value) => setLabelThreshold(value)}
              />
            </PanelSection>

            <PanelSection title="力度" open={sections.force} onToggle={() => toggleSection('force')}>
              <SliderRow
                label="排斥力"
                value={repulsion}
                min={0.2}
                max={3}
                step={0.05}
                display={`${repulsion.toFixed(2)}×`}
                onChange={(value) => {
                  setRepulsion(value);
                  wake(0.35);
                }}
              />
              <SliderRow
                label="连线距离"
                value={linkDistance}
                min={16}
                max={120}
                step={1}
                display={`${linkDistance}`}
                onChange={(value) => {
                  setLinkDistance(value);
                  wake(0.35);
                }}
              />
              <SliderRow
                label="向心引力"
                value={gravity}
                min={0.2}
                max={3}
                step={0.05}
                display={`${gravity.toFixed(2)}×`}
                onChange={(value) => {
                  setGravity(value);
                  wake(0.35);
                }}
              />
            </PanelSection>
          </div>
        </div>
      )}

      <p className="pointer-events-none absolute bottom-2 left-1/2 z-0 -translate-x-1/2 whitespace-nowrap rounded-full bg-[rgba(244,247,250,0.78)] px-2.5 py-1 text-[10px] tracking-[0.05em] text-[#6B7D8F] max-lg:hidden">
        {isEmbed
          ? '拖拽平移 · 滚轮缩放 · 悬停查看亲缘 · 点击亲属进入档案'
          : '拖拽平移 · 滚轮缩放 · 双击自适应 · 节点可拖动 · 点击节点查看档案'}
      </p>

      {hoveredNode && hoverCard && (
        <div
          className="pointer-events-none absolute z-30 w-[246px] rounded-2xl border border-[#DCE4EC] bg-[rgba(255,255,255,0.97)] p-2.5 shadow-[0_18px_40px_-16px_rgba(20,33,46,0.32)] backdrop-blur-md"
          style={{ left: hoverCard.x, top: hoverCard.y }}
          role="tooltip"
        >
          <div className="flex items-start gap-2.5">
            <NodePhoto key={hoveredNode.id} node={hoveredNode} compact />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline gap-x-1.5">
                <strong className="truncate text-[13.5px] font-semibold text-[#14212E]">{hoveredNode.name}</strong>
                <span className="text-[10.5px] text-[#6B7D8F]">#{hoveredNode.studbook_id || '待考'}</span>
              </p>
              <p className="mt-1 flex flex-wrap gap-1 text-[10px] text-[#3B4D5E]">
                {hoveredNode.relation_label && (
                  <span className="rounded-full bg-[#E2F1EB] px-1.5 py-0.5 font-semibold text-[#1F6E58]">
                    {hoveredNode.relation_label}
                  </span>
                )}
                <span className="rounded-full bg-[#E9EFF5] px-1.5 py-0.5">
                  {hoveredNode.gender || '性别待考'}
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.5 ${
                    hoveredNode.life_status === 'living'
                      ? 'bg-[#E2F1EB] text-[#1F6E58]'
                      : hoveredNode.life_status === 'deceased'
                        ? 'bg-[#F7EFE3] text-[#8A6542]'
                        : 'bg-[#E9EFF5] text-[#6B7D8F]'
                  }`}
                >
                  {lifeStatusLabel(hoveredNode.life_status)}
                </span>
              </p>
              <p className="mt-1 truncate text-[10px] text-[#6B7D8F]">
                {hoveredNode.institution
                  || (hoveredNode.relation_label
                    ? '点击进入完整档案'
                    : `${hoveredNode.kinship_count} 位亲属`)}
              </p>
            </div>
          </div>
        </div>
      )}

      {selectedNode && !isEmbed && (
        <aside
          role="dialog"
          aria-label={`${selectedNode.name} 的档案预览`}
          className="absolute bottom-3 left-3 z-30 w-[330px] max-w-[calc(100%-24px)] rounded-2xl border border-[#DCE4EC] bg-[rgba(255,255,255,0.97)] p-3.5 shadow-[0_22px_50px_-18px_rgba(20,33,46,0.28)] backdrop-blur-md max-lg:inset-x-2 max-lg:bottom-2 max-lg:w-auto"
        >
          <button
            type="button"
            aria-label="关闭预览"
            onClick={() => {
              selectedRef.current = -1;
              setSelectedId(null);
              markDirty();
            }}
            className="absolute right-2 top-2 rounded-full p-1 text-[#6B7D8F] transition-colors hover:bg-[#E9EFF5]"
          >
            <X size={13} />
          </button>
          <div className="flex items-start gap-3 pr-5">
            <NodePhoto key={selectedNode.id} node={selectedNode} />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline gap-x-1.5">
                <strong className="truncate text-[15px] font-semibold text-[#14212E]">
                  {selectedNode.name}
                </strong>
                <span className="text-[11px] text-[#6B7D8F]">
                  #{selectedNode.studbook_id || '待考'}
                </span>
              </p>
              <p className="mt-1 flex flex-wrap gap-1 text-[10.5px] text-[#3B4D5E]">
                <span className="rounded-full bg-[#E9EFF5] px-1.5 py-0.5">
                  {selectedNode.gender || '性别待考'}
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.5 ${
                    selectedNode.life_status === 'living'
                      ? 'bg-[#E2F1EB] text-[#1F6E58]'
                      : selectedNode.life_status === 'deceased'
                        ? 'bg-[#F7EFE3] text-[#8A6542]'
                        : 'bg-[#E9EFF5] text-[#6B7D8F]'
                  }`}
                >
                  {lifeStatusLabel(selectedNode.life_status)}
                </span>
                <span className="rounded-full bg-[#E9EFF5] px-1.5 py-0.5">
                  {selectedNode.kinship_count} 位亲属
                </span>
              </p>
              {selectedNode.institution && (
                <p className="mt-1 truncate text-[10.5px] text-[#6B7D8F]">
                  {selectedNode.institution}
                </p>
              )}
            </div>
          </div>
          {relatives.length > 0 && (
            <div className="mt-3">
              <p className="mb-1.5 text-[10.5px] font-semibold tracking-[0.08em] text-[#6B7D8F]">
                一步亲属 · 点击聚焦
              </p>
              <div className="flex max-h-[64px] flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                {relatives.slice(0, 12).map((relative) => (
                  <button
                    key={relative.id}
                    type="button"
                    onClick={() => handleRelativeClick(relative.id)}
                    className="inline-flex items-center gap-1 rounded-full border border-[#C8D5E2] bg-white/70 px-2 py-0.5 text-[10.5px] text-[#3B4D5E] transition-colors hover:border-[#4E789B] hover:bg-[#E4EDF5]"
                  >
                    {relative.name}
                    <span className="text-[9.5px] text-[#6B7D8F]">{relative.role}</span>
                  </button>
                ))}
                {relatives.length > 12 && (
                  <span className="inline-flex items-center rounded-full bg-[#E9EFF5] px-2 py-0.5 text-[10.5px] text-[#6B7D8F]">
                    +{relatives.length - 12}
                  </span>
                )}
              </div>
            </div>
          )}
          <a
            href={`#/panda/${encodeURIComponent(selectedNode.id)}`}
            className="mt-3 inline-flex w-full items-center justify-center gap-1 rounded-xl bg-[#244C6E] px-3 py-2 text-[12px] font-semibold text-[#F8FAFC] transition-colors hover:bg-[#183650]"
          >
            查看完整档案 →
          </a>
        </aside>
      )}
    </section>
  );
};

function readHashFocusId(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = window.location.hash || '';
  const queryIndex = raw.indexOf('?');
  if (queryIndex < 0) return null;
  const focus = new URLSearchParams(raw.slice(queryIndex + 1)).get('focus');
  const trimmed = focus?.trim();
  return trimmed ? trimmed : null;
}

export const GlobalFamilyGraphCanvas: React.FC<{ focusId?: string | null }> = ({ focusId }) => {
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('loading');
  const [graph, setGraph] = useState<PublicGlobalGraphResponse | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [hashFocusId, setHashFocusId] = useState<string | null>(() => readHashFocusId());

  useEffect(() => {
    const onHashChange = () => setHashFocusId(readHashFocusId());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setStatus('loading');
    fetchPublicGlobalFamilyGraph(controller.signal)
      .then((response) => {
        if (!active) return;
        setGraph(response);
        setStatus('ready');
      })
      .catch(() => {
        if (!active) return;
        setStatus('error');
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [reloadToken]);

  if (status === 'loading') {
    return (
      <section className={STAGE_CLASS} style={STAGE_BACKDROP} aria-label="全站大熊猫家族关系星图">
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-[#3B4D5E]" role="status" aria-live="polite">
          <span className="flex h-12 w-12 animate-pulse items-center justify-center rounded-full bg-[#E4EDF5] text-[#244C6E]">
            <Sprout size={22} strokeWidth={1.5} />
          </span>
          <p className="text-[12.5px]">正在构建全站家族关系星图…</p>
          <p className="text-[11px] text-[#6B7D8F]">904 只大熊猫 · 确定性亲缘解析 · 零 LLM</p>
        </div>
      </section>
    );
  }

  if (status === 'error' || !graph) {
    return (
      <section className={STAGE_CLASS} style={STAGE_BACKDROP} aria-label="全站大熊猫家族关系星图">
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-[#3B4D5E]" role="alert">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F7EFE3] text-[#B57B38]">
            <Sprout size={22} strokeWidth={1.5} />
          </span>
          <p className="text-[13px] font-medium">星图数据暂时无法加载</p>
          <p className="max-w-[320px] text-[11.5px] text-[#6B7D8F]">
            请确认后端服务可用后重试，星图仅展示已发布的公开档案。
          </p>
          <button
            type="button"
            onClick={() => setReloadToken((token) => token + 1)}
            className="rounded-full bg-[#244C6E] px-4 py-1.5 text-[12px] font-semibold text-[#F8FAFC] transition-colors hover:bg-[#183650]"
          >
            重新加载
          </button>
        </div>
      </section>
    );
  }

  return <FamilyStarGraph data={graph} focusId={focusId ?? hashFocusId} />;
};
