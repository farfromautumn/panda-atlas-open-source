import { getApiBaseUrl } from '../services/config';
import { apiUnavailableMessage } from '../services/coldStart';

export type PublicPageName =
  | 'home'
  | 'panda'
  | 'family-tree'
  | 'homes'
  | 'guardians'
  | 'public-good';
export type PublicLifeStatus = 'living' | 'deceased' | 'unknown';
/** 「熊猫家园」页的初始分类标签；`/institutions` 旧路由平滑兼容为园所基地。 */
export type PublicHomesTab = 'all' | 'institution' | 'county' | 'habitat';

export function lifeStatusLabel(status: PublicLifeStatus | string): string {
  if (status === 'living') return '在世';
  if (status === 'deceased') return '已故';
  return '状态待考';
}

export function locationSuffixLabel(
  locationLabelType: 'current' | 'last_recorded' | undefined,
  status: PublicLifeStatus | string,
): string {
  if (status === 'deceased') return '最后记录地';
  if (status === 'unknown' || locationLabelType === 'last_recorded') return '原库记录地';
  return '当前所在地';
}

export interface PublicPageRoute {
  name: PublicPageName;
  pandaId?: string;
  /** `#/institutions` 兼容路由携带的默认分类。 */
  initialTab?: PublicHomesTab;
  /** 例如 `#/panda/123#sec-people` 中的 `sec-people`。 */
  section?: string;
}

export interface PublicCard {
  id: string;
  legacy_panda_id: string;
  name: string;
  aliases: string[];
  studbook_id: string | null;
  gender: string | null;
  life_status: PublicLifeStatus;
  birth_date: string | null;
  death_date: string | null;
  age_label: string | null;
  display_location: string | null;
  location_label_type: 'current' | 'last_recorded';
  photo_url: string | null;
  photo_count: number;
  has_video: boolean;
  family_name: string | null;
  kinship_count: number;
  updated_at: string | null;
}

export interface PublicListResponse {
  items: PublicCard[];
  total: number;
  page: number;
  page_size: number;
  pages: number;
}

export interface PublicFilters {
  total: number;
  life_status: { living: number; deceased: number; unknown?: number };
  genders: Array<{ value: string; count: number }>;
  institutions: Array<{ name: string; count: number }>;
  countries: Array<{ name: string; count: number }>;
  pandas_with_kinship: number;
  country_filter_available: boolean;
  country_note: string;
}

export interface PublicGraphNode {
  id: string;
  name: string;
  gender: string | null;
  life_status: PublicLifeStatus;
  studbook_id: string | null;
  photo_url?: string | null;
  relation: 'center' | 'parent' | 'sibling' | 'child' | 'grandparent';
  /** 可选的人类可读亲属称谓（母亲 / 父亲 / 外婆 …），旧快照可能缺失。 */
  relation_label?: string | null;
  /** 与图节点 id 等价的旧档案编号；旧快照可能只给 id。 */
  legacy_panda_id?: string | null;
}

export interface PublicGraphEdge {
  source: string;
  target: string;
  relation: 'parent' | 'sibling' | 'child' | 'grandparent';
}

export interface PublicFamilyGraph {
  center: PublicGraphNode;
  parents: PublicGraphNode[];
  siblings: PublicGraphNode[];
  children: PublicGraphNode[];
  grandparents: PublicGraphNode[];
  nodes: PublicGraphNode[];
  edges: PublicGraphEdge[];
  has_second_hop: boolean;
}

export interface PublicGlobalGraphNode {
  id: string;
  name: string;
  studbook_id: string | null;
  gender: string | null;
  life_status: PublicLifeStatus;
  birth_year: string | null;
  institution: string | null;
  kinship_count: number;
  cluster_id: number;
  cluster_size: number;
  photo_url: string | null;
  /** Optional human-readable kinship label used by embedded individual graphs. */
  relation_label?: string | null;
}

export interface PublicGlobalGraphEdge {
  source: string;
  target: string;
  relation: 'parent' | 'child' | 'sibling' | 'grandparent';
  role: string;
}

export interface PublicGlobalGraphCluster {
  cluster_id: number;
  size: number;
  hub_id: string;
  hub_name: string;
}

export interface PublicGlobalGraphStats {
  total_nodes: number;
  connected_nodes: number;
  isolated_nodes: number;
  total_edges: number;
  rendered_edges: number;
  cluster_count: number;
  top_clusters: PublicGlobalGraphCluster[];
}

export interface PublicGlobalGraphResponse {
  nodes: PublicGlobalGraphNode[];
  edges: PublicGlobalGraphEdge[];
  stats: PublicGlobalGraphStats;
}

export interface PublicTimelineItem {
  date: string | null;
  date_label: string;
  title: string;
  description: string;
  source_type: string;
  source_label: string;
  evidence_excerpt: string;
}

export interface PublicStory {
  title: string;
  body: string;
  source_label: string;
}

export interface PublicProvenance {
  kinship_edges: number;
  structured_edges: number;
  text_edges: number;
  timeline_items: number;
  story_items: number;
  source_labels: string[];
  note: string;
}

export interface PublicBiographySection {
  title: string;
  body: string;
}

export interface PublicGalleryItem {
  url: string;
  is_cover: boolean;
}

export interface PublicVideoItem {
  url: string;
  title: string;
}

export interface PublicPersonMention {
  role: string;
  label: string;
  excerpt: string;
  source_label: string;
}

export interface PublicRegionHierarchy {
  province?: string;
  city?: string;
  county?: string;
  township?: string;
  village?: string;
  zoo?: string;
  community?: string;
}

export interface PublicParkPanda {
  legacy_panda_id: string;
  name: string;
  studbook_id?: string | null;
  gender?: string | null;
  photo_url?: string | null;
  life_status?: PublicLifeStatus | null;
}

export interface PublicDetail extends PublicCard {
  birth_place: string | null;
  location: string | null;
  country: string | null;
  institution_official_url: string | null;
  intro: string | null;
  personality_traits: string | null;
  biography: string | null;
  biography_sections: PublicBiographySection[];
  ancestral_place: string | null;
  area_type: string | null;
  area_type_label: string | null;
  region_name: string | null;
  region_hierarchy: PublicRegionHierarchy | null;
  is_wild: boolean | null;
  reference_material: string[];
  gallery: PublicGalleryItem[];
  gallery_count: number;
  videos: PublicVideoItem[];
  people_mentions: PublicPersonMention[];
  related_works: Array<{ title: string; source_label?: string }>;
  fan_groups: Array<{ name: string }>;
  family_graph: PublicFamilyGraph | null;
  timeline: PublicTimelineItem[];
  stories: PublicStory[];
  provenance_summary: PublicProvenance;
  /** 同园伙伴（旧快照可能缺失，读取时需判空）。 */
  same_park_pandas?: PublicParkPanda[];
  same_park_total?: number;
}

// ---------------------------------------------------------------------------
// 园所基地名录（动物园 / 繁育基地聚合）
// ---------------------------------------------------------------------------

export interface PublicInstitutionPanda {
  legacy_panda_id: string;
  name: string;
  photo_url?: string | null;
  studbook_id?: string | null;
}

export interface PublicInstitutionCard {
  name: string;
  country?: string | null;
  province?: string | null;
  city?: string | null;
  /** 现居该机构的已审核个体数（后端字段）。 */
  living_count?: number;
  /** 该机构在底库中收录的总个体数（含已故/迁出）。 */
  total_count?: number;
  deceased_count?: number;
  /** 兼容旧字段名。 */
  total_pandas?: number;
  collected_pandas?: number;
  cover_photo_url?: string | null;
  official_url?: string | null;
  sample_pandas?: PublicInstitutionPanda[];
}

export interface PublicInstitutionsSummary {
  institution_count: number;
  total_pandas: number;
  countries: string[] | number;
  provinces: string[] | number;
}

export interface PublicInstitutionsResponse {
  items: PublicInstitutionCard[];
  summary: PublicInstitutionsSummary;
  /** 可选的服务端筛选维度；缺失时由卡片数据在前端聚合。 */
  filters?: {
    countries?: Array<{ name: string; count: number }>;
    provinces?: Array<{ name: string; count: number }>;
  };
}

export interface PublicListParams {
  q?: string;
  life_status?: 'all' | PublicLifeStatus;
  institution?: string;
  country?: string;
  gender?: string;
  sort?: 'updated_desc' | 'studbook_asc' | 'kinship_first';
  page?: number;
  page_size?: number;
}

export class PublicApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Accept: 'application/json' },
    signal,
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw new PublicApiError(0, apiUnavailableMessage(baseUrl));
  });
  if (!response.ok) {
    throw new PublicApiError(response.status, `请求失败（${response.status}）`);
  }
  return (await response.json()) as T;
}

export function fetchPublicFilters(signal?: AbortSignal): Promise<PublicFilters> {
  return getJson<PublicFilters>('/api/v1/public/filters', signal);
}

export function fetchPublicPandas(
  params: PublicListParams = {},
  signal?: AbortSignal,
): Promise<PublicListResponse> {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.life_status && params.life_status !== 'all') query.set('life_status', params.life_status);
  if (params.institution) query.set('institution', params.institution);
  if (params.country) query.set('country', params.country);
  if (params.gender) query.set('gender', params.gender);
  if (params.sort) query.set('sort', params.sort);
  if (params.page) query.set('page', String(params.page));
  if (params.page_size) query.set('page_size', String(params.page_size));
  const suffix = query.size ? `?${query}` : '';
  return getJson<PublicListResponse>(`/api/v1/public/pandas${suffix}`, signal);
}

export function fetchPandaDetail(pandaId: string, signal?: AbortSignal): Promise<PublicDetail> {
  return getJson<PublicDetail>(`/api/v1/public/pandas/${encodeURIComponent(pandaId)}`, signal);
}

export function fetchPublicGlobalFamilyGraph(
  signal?: AbortSignal,
): Promise<PublicGlobalGraphResponse> {
  return getJson<PublicGlobalGraphResponse>('/api/v1/public/family-graph', signal);
}

export function fetchPublicInstitutions(
  signal?: AbortSignal,
): Promise<PublicInstitutionsResponse> {
  return getJson<PublicInstitutionsResponse>('/api/v1/public/institutions', signal);
}

// ---------------------------------------------------------------------------
// 熊猫家园（园所基地 / 熊猫村县 / 山系与保护区）
// ---------------------------------------------------------------------------

export interface PublicHomePandaRef {
  legacy_panda_id: string | null;
  name: string;
  photo_url: string | null;
  studbook_id: string | null;
}

export interface PublicHomesInstitution {
  name: string;
  province: string;
  country: string;
  category: string;
  living_count: number;
  total_count: number;
  cover_url: string | null;
  official_url: string | null;
  samples: PublicHomePandaRef[];
}

export interface PublicHomesSection {
  key: string;
  title: string;
  body: string;
}

export interface PublicHomesVillage {
  name: string;
  tag: string;
}

export interface PublicHomesCounty {
  name: string;
  province: string;
  description: string;
  village_count: number;
  forester_count: number;
  panda_count: number;
  cover_url: string | null;
  sections: PublicHomesSection[];
  villages: PublicHomesVillage[];
  samples: PublicHomePandaRef[];
}

export interface PublicHomesHabitat {
  name: string;
  region: string;
  category: string;
  mentions: number;
  summary: string;
  counties: string[];
  cover_url: string | null;
  samples: PublicHomePandaRef[];
}

export interface PublicHomesSummary {
  institution_count: number;
  county_count: number;
  habitat_count: number;
  panda_count: number;
}

export interface PublicHomesResponse {
  institutions: PublicHomesInstitution[];
  counties: PublicHomesCounty[];
  habitats: PublicHomesHabitat[];
  summary: PublicHomesSummary;
}

// ---------------------------------------------------------------------------
// 熊猫守护者（护林员 / 饲养员 / 公益团队）
// ---------------------------------------------------------------------------

export type PublicGuardianRole = 'forester' | 'keeper' | 'organization';

export interface PublicGuardianMeta {
  label: string;
  value: string;
}

export interface PublicGuardianItem {
  id: string;
  role: PublicGuardianRole;
  name: string;
  role_label: string;
  region: string;
  excerpt: string;
  story: string;
  woodland_label: string;
  photos: string[];
  panda_id: string | null;
  panda_name: string | null;
  organization: string | null;
  meta: PublicGuardianMeta[];
}

export interface PublicGuardiansSummary {
  total: number;
  forester: number;
  keeper: number;
  organization: number;
}

export interface PublicGuardiansResponse {
  items: PublicGuardianItem[];
  summary: PublicGuardiansSummary;
}

/** 公开溯源统计（仅声明前端读取到的字段，旧快照允许缺失）。 */
export interface PublicTraceabilityPayload {
  counties?: Array<Record<string, unknown>>;
  place_categories?: Array<Record<string, unknown>>;
  showcases?: Array<Record<string, unknown>>;
  metrics?: Record<string, unknown>;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function numberOf(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function firstText(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = textOf(source[key]);
    if (value) return value;
  }
  return '';
}

function safeHttpUrl(value: unknown): string | null {
  const text = textOf(value);
  return /^https?:\/\//i.test(text) ? text : null;
}

function toPandaRefs(value: unknown, limit = 6): PublicHomePandaRef[] {
  return listOf(value)
    .map((entry) => recordOf(entry))
    .map((entry) => {
      const legacyId = firstText(entry, ['legacy_panda_id', 'id', 'panda_id']);
      const name = firstText(entry, ['name', 'panda_name']);
      if (!legacyId && !name) return null;
      return {
        legacy_panda_id: legacyId || null,
        name: name || '待考个体',
        photo_url: firstText(entry, ['photo_url', 'cover_photo_url']) || null,
        studbook_id: firstText(entry, ['studbook_id']) || null,
      } satisfies PublicHomePandaRef;
    })
    .filter((entry): entry is PublicHomePandaRef => entry !== null)
    .slice(0, limit);
}

const PROVINCE_PATTERN =
  /(北京|天津|河北|山西|内蒙古|辽宁|吉林|黑龙江|上海|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|重庆|四川|贵州|云南|西藏|陕西|甘肃|青海|宁夏|新疆|香港|澳门|台湾)/;

function provinceOf(value: unknown): string {
  const text = textOf(value);
  if (!text) return '';
  const matched = PROVINCE_PATTERN.exec(text);
  return matched ? matched[1] : '';
}

const HABITAT_PATTERN =
  /[\u4E00-\u9FA5A-Za-z0-9·]{2,18}?(?:国家级自然保护区|自然保护区|保护区|国家公园|山系|山脉)/g;

function extractHabitatName(value: unknown): string {
  const text = textOf(value);
  if (!text) return '';
  const matched = HABITAT_PATTERN.exec(text);
  HABITAT_PATTERN.lastIndex = 0;
  if (!matched) return '';
  const province = provinceOf(matched[0]);
  const name = province && matched[0].startsWith(province)
    ? matched[0].slice(province.length)
    : matched[0];
  return name.replace(/^[和省市区县·\s]+/, '').trim();
}

/** 区县 / 保护地级地名，例如「四川省汶川县」→「汶川县」。 */
function matchCountyName(value: unknown): string {
  const text = textOf(value);
  if (!text) return '';
  const pattern = /(?:^|[\s·・,，、;；/|()（）省市自治区特别行政区])([\u4E00-\u9FA5]{2,4}(?:县|市|区|旗))/g;
  const names: string[] = [];
  let matched: RegExpExecArray | null = pattern.exec(text);
  while (matched) {
    names.push(matched[1]);
    matched = pattern.exec(text);
  }
  return names.length > 0 ? names[names.length - 1] : '';
}function normalizeHomes(payload: unknown): PublicHomesResponse {
  const root = recordOf(payload);
  const institutions = listOf(root.institutions)
    .map((entry) => {
      const raw = recordOf(entry);
      const name = textOf(raw.name);
      if (!name) return null;
      const province = firstText(raw, ['province']);
      return {
        name,
        province,
        country: firstText(raw, ['country']),
        category:
          firstText(raw, ['kind_label', 'institution_type', 'type']) || '园所基地',
        living_count: numberOf(raw.living_count, numberOf(raw.panda_count, numberOf(raw.total_pandas, 0))),
        total_count: numberOf(raw.total_count, numberOf(raw.total_pandas, 0)),
        cover_url: firstText(raw, ['cover_photo_url', 'photo_url', 'cover_url']) || null,
        official_url: safeHttpUrl(raw.official_url) ?? safeHttpUrl(raw.official_site_url),
        samples: toPandaRefs(raw.sample_pandas, 3),
      } satisfies PublicHomesInstitution;
    })
    .filter((entry): entry is PublicHomesInstitution => entry !== null);

  const counties = listOf(root.counties)
    .map((entry) => {
      const raw = recordOf(entry);
      const name = textOf(raw.name);
      if (!name) return null;
      const samples = toPandaRefs(raw.sample_pandas, 6);
      const sections = listOf(raw.sections)
        .map((section) => {
          const block = recordOf(section);
          const title = firstText(block, ['title', 'label', 'name']);
          const body = firstText(block, ['body', 'content', 'text']);
          if (!title || !body) return null;
          return {
            key: firstText(block, ['key']) || title,
            title,
            body,
          } satisfies PublicHomesSection;
        })
        .filter((section): section is PublicHomesSection => section !== null);
      return {
        name,
        province: firstText(raw, ['province']) || provinceOf(name),
        description: firstText(raw, ['description', 'summary', 'intro']),
        village_count: numberOf(raw.village_count, numberOf(raw.villages, 0)),
        forester_count: numberOf(raw.forester_count, 0),
        panda_count: numberOf(raw.panda_count, samples.length),
        cover_url:
          firstText(raw, ['photo_url', 'cover_photo_url', 'cover_url']) ||
          samples.find((sample) => sample.photo_url)?.photo_url ||
          null,
        sections,
        villages: listOf(raw.villages)
          .map((village) => {
            if (typeof village === 'string') {
              const name = village.trim();
              return name ? { name, tag: '' } : null;
            }
            const block = recordOf(village);
            const name = firstText(block, ['name', 'village', 'label']);
            return name ? { name, tag: firstText(block, ['tag', 'county', 'note']) } : null;
          })
          .filter((village): village is PublicHomesVillage => village !== null),
        samples,
      } satisfies PublicHomesCounty;
    })
    .filter((entry): entry is PublicHomesCounty => entry !== null);

  const habitats = listOf(root.habitats)
    .map((entry) => {
      const raw = recordOf(entry);
      const name = textOf(raw.name);
      if (!name) return null;
      const samples = toPandaRefs(raw.sample_pandas, 6);
      return {
        name,
        region: firstText(raw, ['region', 'province']) || provinceOf(name),
        category: firstText(raw, ['category', 'kind', 'type']) || '分布山系',
        mentions: numberOf(raw.archive_mentions_count, numberOf(raw.mentions, numberOf(raw.panda_count, 0))),
        summary: firstText(raw, ['summary', 'description']),
        counties: listOf(raw.counties)
          .map((county) => (typeof county === 'string' ? county.trim() : firstText(recordOf(county), ['name'])))
          .filter(Boolean),
        cover_url:
          firstText(raw, ['photo_url', 'cover_photo_url', 'cover_url']) ||
          samples.find((sample) => sample.photo_url)?.photo_url ||
          null,
        samples,
      } satisfies PublicHomesHabitat;
    })
    .filter((entry): entry is PublicHomesHabitat => entry !== null);

  const summarySource = recordOf(root.summary);
  return {
    institutions,
    counties,
    habitats,
    summary: {
      institution_count: numberOf(summarySource.institution_count, institutions.length),
      county_count: numberOf(summarySource.county_count, counties.length),
      habitat_count: numberOf(summarySource.habitat_count, habitats.length),
      panda_count: numberOf(summarySource.panda_count, 0),
    },
  };
}

/** 旧版后端缺少 `/homes` 时，用园所名录 + 公开溯源做确定性降级，不补写、不推断。 */
async function buildHomesFallback(signal?: AbortSignal): Promise<PublicHomesResponse> {
  const [institutionsResult, traceResult] = await Promise.allSettled([
    fetchPublicInstitutions(signal),
    getJson<PublicTraceabilityPayload>('/api/v1/public/traceability', signal),
  ]);
  if (signal?.aborted) throw new Error('aborted');

  const institutions =
    institutionsResult.status === 'fulfilled'
      ? normalizeHomes({ institutions: institutionsResult.value.items }).institutions
      : [];
  const trace = traceResult.status === 'fulfilled' ? recordOf(traceResult.value) : {};

  // 旧快照可能没有服务端区县聚合，此时按示范档案的地点原文做确定性归并。
  let countyRows: unknown[] = listOf(trace.counties);
  if (countyRows.length === 0) {
    const derived = new Map<string, { pandas: Map<string, PublicHomePandaRef>; clues: number }>();
    for (const showcase of listOf(trace.showcases)) {
      const rawShowcase = recordOf(showcase);
      const subject = toPandaRefs([recordOf(rawShowcase.subject)], 1)[0] ?? null;
      for (const field of listOf(rawShowcase.place_fields)) {
        const rawField = recordOf(field);
        const key = textOf(rawField.key);
        if (!['ancestral_place', 'wild_rescue_or_origin', 'reintroduction_target', 'village_or_habitat'].includes(key)) {
          continue;
        }
        const name = matchCountyName(rawField.value);
        if (!name) continue;
        const bucket = derived.get(name) ?? { pandas: new Map<string, PublicHomePandaRef>(), clues: 0 };
        bucket.clues += 1;
        if (subject) bucket.pandas.set(subject.legacy_panda_id ?? subject.name, subject);
        derived.set(name, bucket);
      }
    }
    countyRows = Array.from(derived.entries())
      .sort((a, b) => b[1].pandas.size - a[1].pandas.size)
      .slice(0, 12)
      .map(([name, bucket]) => ({
        name,
        panda_count: bucket.pandas.size,
        wild_or_village_count: bucket.clues,
        sample_pandas: Array.from(bucket.pandas.values()).slice(0, 3),
      }));
  }

  const counties: PublicHomesCounty[] = countyRows
    .map((entry): PublicHomesCounty | null => {
      const raw = recordOf(entry);
      const name = textOf(raw.name);
      if (!name) return null;
      const samples = toPandaRefs(raw.sample_pandas, 3);
      const pandaCount = numberOf(raw.panda_count, samples.length);
      const wildOrVillage = numberOf(raw.wild_or_village_count, numberOf(raw.clue_count, 0));
      return {
        name,
        province: firstText(raw, ['province']) || provinceOf(name),
        description:
          [
            pandaCount > 0 ? `已审核档案提及 ${pandaCount} 只熊猫` : '暂无已审核个体记录',
            wildOrVillage > 0 ? `${wildOrVillage} 条野外或村落线索` : '野外与村落线索待补充',
          ].join('，'),
        village_count: numberOf(raw.village_count, wildOrVillage),
        forester_count: 0,
        panda_count: pandaCount,
        cover_url:
          firstText(raw, ['photo_url']) ||
          samples.find((sample) => sample.photo_url)?.photo_url ||
          null,
        sections: [],
        villages: [],
        samples,
      } satisfies PublicHomesCounty;
    })
    .filter((entry): entry is PublicHomesCounty => entry !== null)
    .slice(0, 12);

  const habitatBuckets = new Map<string, { pandas: Map<string, PublicHomePandaRef>; mentions: number }>();
  for (const showcase of listOf(trace.showcases)) {
    const rawShowcase = recordOf(showcase);
    const subject = recordOf(rawShowcase.subject);
    const pandaRef = toPandaRefs([subject], 1)[0] ?? null;
    for (const field of listOf(rawShowcase.place_fields)) {
      const rawField = recordOf(field);
      const key = textOf(rawField.key);
      if (!['wild_rescue_or_origin', 'reintroduction_target', 'village_or_habitat'].includes(key)) continue;
      const habitat = extractHabitatName(rawField.value);
      if (!habitat) continue;
      const bucket = habitatBuckets.get(habitat) ?? { pandas: new Map<string, PublicHomePandaRef>(), mentions: 0 };
      bucket.mentions += 1;
      if (pandaRef) bucket.pandas.set(pandaRef.legacy_panda_id ?? pandaRef.name, pandaRef);
      habitatBuckets.set(habitat, bucket);
    }
  }

  const habitats: PublicHomesHabitat[] = Array.from(habitatBuckets.entries())
    .map(([name, bucket]) => ({
      name,
      region: provinceOf(name),
      category: /保护区|国家公园/.test(name) ? '自然保护区' : '分布山系',
      mentions: bucket.pandas.size || bucket.mentions,
      summary: '引用自已审核档案的地点原文，仅统计被明确提及的个体。',
      counties: [],
      cover_url:
        Array.from(bucket.pandas.values()).find((panda) => panda.photo_url)?.photo_url ?? null,
      samples: Array.from(bucket.pandas.values()).slice(0, 6),
    }))
    .sort((a, b) => b.mentions - a.mentions)
    .slice(0, 9);

  if (
    institutionsResult.status === 'rejected' &&
    traceResult.status === 'rejected'
  ) {
    throw institutionsResult.reason instanceof Error
      ? institutionsResult.reason
      : new Error('无法加载熊猫家园数据。');
  }

  return {
    institutions,
    counties,
    habitats,
    summary: {
      institution_count: institutions.length,
      county_count: counties.length,
      habitat_count: habitats.length,
      panda_count: 0,
    },
  };
}

export async function fetchPublicHomes(signal?: AbortSignal): Promise<PublicHomesResponse> {
  try {
    const payload = await getJson<unknown>('/api/v1/public/homes', signal);
    return normalizeHomes(payload);
  } catch (error) {
    if (signal?.aborted) throw error;
    return buildHomesFallback(signal);
  }
}

const GUARDIAN_ROLE_LABEL: Record<PublicGuardianRole, string> = {
  forester: '山林巡护',
  keeper: '熊猫饲养',
  organization: '公益同行',
};

function normalizeGuardianRole(value: unknown): PublicGuardianRole {
  const text = textOf(value).toLowerCase();
  if (/forest|ranger|patrol|护林|巡护|林农/.test(text)) return 'forester';
  if (/keeper|feeder|饲养|奶爸|奶妈/.test(text)) return 'keeper';
  return 'organization';
}

function normalizeGuardians(payload: unknown): PublicGuardiansResponse {
  const root = recordOf(payload);
  const items: PublicGuardianItem[] = [];
  listOf(root.items).forEach((entry, index) => {
    const raw = recordOf(entry);
    const name = firstText(raw, ['name', 'title', 'display_name']);
    if (!name) return;
    const role = normalizeGuardianRole(
      firstText(raw, ['role', 'role_type', 'category', 'kind', 'type']),
    );
    const photos = [
      ...listOf(raw.photos)
        .map((photo) => (typeof photo === 'string' ? photo.trim() : firstText(recordOf(photo), ['url', 'src'])))
        .filter(Boolean),
      firstText(raw, ['photo_url', 'cover_photo_url', 'avatar_url']),
    ].filter((photo, photoIndex, all): photo is string => Boolean(photo) && all.indexOf(photo) === photoIndex);

    const region = [
      firstText(raw, ['province']),
      firstText(raw, ['city', 'county', 'county_name']),
      firstText(raw, ['village', 'village_name']),
    ].filter(Boolean).join(' · ') || firstText(raw, ['region_label', 'region', 'location']);

    const woodlandMu = firstText(raw, ['woodland_area_mu', 'woodland_mu', 'forest_area_mu', 'area_mu']);
    const woodlandLabel =
      firstText(raw, ['woodland_label']) ||
      (woodlandMu
        ? `${woodlandMu} 亩山林${firstText(raw, ['village']) ? ` · ${firstText(raw, ['village'])}` : ''}`
        : '');

    const story = firstText(raw, ['story', 'bio', 'description', 'summary']);
    const excerpt = firstText(raw, ['excerpt', 'quote', 'highlights']) || story;
    const pandaId = firstText(raw, ['panda_id', 'legacy_panda_id', 'subject_panda_id']);
    const pandaName = firstText(raw, ['panda_name', 'subject_panda_name']);

    const meta: PublicGuardianMeta[] = [];
    const organization = firstText(raw, ['organization', 'org_name', 'affiliation']);
    if (organization) meta.push({ label: '所属团队', value: organization });
    const orgType = firstText(raw, ['org_type', 'organization_type']);
    if (orgType) meta.push({ label: '团队类型', value: orgType });
    if (region) meta.push({ label: '所在地区', value: region });
    if (woodlandMu) meta.push({ label: '巡护林地', value: `${woodlandMu} 亩` });
    const years = firstText(raw, ['years', 'serve_years', 'years_active']);
    if (years) meta.push({ label: '守护年限', value: `${years} 年` });
    if (pandaName) meta.push({ label: '守护个体', value: pandaName });

    items.push({
      id: firstText(raw, ['id', 'slug', 'guardian_id']) || `guardian-${index}`,
      role,
      name,
      role_label: firstText(raw, ['role_label']) || GUARDIAN_ROLE_LABEL[role],
      region,
      excerpt: excerpt.length > 110 ? `${excerpt.slice(0, 110)}…` : excerpt,
      story,
      woodland_label: woodlandLabel,
      photos,
      panda_id: pandaId || null,
      panda_name: pandaName || null,
      organization: organization || null,
      meta,
    });
  });

  const summarySource = recordOf(root.summary);
  const countByRole = (role: PublicGuardianRole) => items.filter((item) => item.role === role).length;
  return {
    items,
    summary: {
      total: numberOf(summarySource.total, items.length),
      forester: numberOf(summarySource.forester, countByRole('forester')),
      keeper: numberOf(summarySource.keeper, countByRole('keeper')),
      organization: numberOf(summarySource.organization, countByRole('organization')),
    },
  };
}

/** `/guardians` 尚未上线时，用已审核机构名录串起「公益同行」团队档案。 */
async function buildGuardiansFallback(signal?: AbortSignal): Promise<PublicGuardiansResponse> {
  const institutions = await fetchPublicInstitutions(signal);
  const items: PublicGuardianItem[] = institutions.items
    .filter((entry) => Boolean(textOf(entry.name)))
    .slice(0, 24)
    .map((entry, index) => {
      const name = textOf(entry.name);
      const province = textOf(entry.province);
      const living = numberOf(entry.living_count, numberOf(entry.total_pandas, 0));
      const photos = [
        textOf(entry.cover_photo_url),
        ...toPandaRefs(entry.sample_pandas, 2).map((panda) => panda.photo_url ?? ''),
      ].filter(Boolean);
      return {
        id: `institution-${index}`,
        role: 'organization',
        name,
        role_label: GUARDIAN_ROLE_LABEL.organization,
        region: [province, textOf(entry.city)].filter(Boolean).join(' · '),
        excerpt: `已审核机构档案：位于${province || '待考地区'}，现居 ${living} 只大熊猫。`,
        story: `该机构已通过公开底库的机构审核，当前在册档案记录现居大熊猫 ${living} 只。团队照护、饲养与科普工作的原文依据以机构发布与审核记录为准，尚未接入独立的人物档案。`,
        woodland_label: '',
        photos,
        panda_id: null,
        panda_name: null,
        organization: name,
        meta: [
          { label: '团队类型', value: textOf((entry as { category?: string }).category) || '园所基地' },
          { label: '所在地区', value: province || '待考地区' },
          { label: '在册个体', value: `${living} 只` },
        ],
      } satisfies PublicGuardianItem;
    });
  return {
    items,
    summary: {
      total: items.length,
      forester: 0,
      keeper: 0,
      organization: items.length,
    },
  };
}

export async function fetchPublicGuardians(signal?: AbortSignal): Promise<PublicGuardiansResponse> {
  try {
    const payload = await getJson<unknown>('/api/v1/public/guardians', signal);
    return normalizeGuardians(payload);
  } catch (error) {
    if (signal?.aborted) throw error;
    return buildGuardiansFallback(signal);
  }
}

/**
 * 归一化媒体地址：云端环境可能写入 ``https//host/path`` 这类缺冒号的协议前缀，
 * 必须先修复，再判断是否为绝对地址；否则会被错误拼接到 ``getApiBaseUrl()`` 后面。
 */
export function resolveMediaUrl(rawUrl: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/^(https?):*\/+/i, (_match, protocol: string) => `${protocol.toLowerCase()}://`);
  if (/^https?:\/\//i.test(normalized)) return normalized;
  if (/^(data|blob):/i.test(normalized)) return normalized;
  if (normalized.startsWith('//')) return `https:${normalized}`;
  const baseUrl = getApiBaseUrl();
  return `${baseUrl}${normalized.startsWith('/') ? '' : '/'}${normalized}`;
}

export function publicMediaUrl(photoUrl: string): string {
  return resolveMediaUrl(photoUrl);
}

export function publicVideoUrl(videoUrl: string): string {
  return resolveMediaUrl(videoUrl);
}

// ---------------------------------------------------------------------------
// 详情页互动：评论、点赞、置顶与影像投稿（SQLite + 磁盘持久化）
// ---------------------------------------------------------------------------

export type PublicCommentStatus = 'published' | 'hidden';
export type PublicMediaStatus = 'pending' | 'approved' | 'rejected';
export type PublicMediaKind = 'photo' | 'video';

export interface PublicInteractionComment {
  id: string;
  panda_id: string;
  author: string;
  body: string;
  tag: string | null;
  pinned: boolean;
  likes: number;
  status: PublicCommentStatus;
  status_label: string;
  created_at: string;
}

export interface PublicInteractionMedia {
  id: string;
  panda_id: string;
  kind: PublicMediaKind;
  filename: string;
  title: string;
  caption: string | null;
  author: string;
  shot_date: string | null;
  likes: number;
  status: PublicMediaStatus;
  status_label: string;
  url: string;
  content_type: string;
  /** 是否属于当前浏览器（通过 include_ids 带出的自有投稿）。
   *  服务端可能省略该字段，故按可选处理。 */
  mine?: boolean;
  reviewer: string | null;
  review_note: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface PublicInteractionFeed {
  panda_id: string;
  comments: PublicInteractionComment[];
  media: PublicInteractionMedia[];
  counts: { comments: number; media: number };
}

/** 创建评论 / 投稿的响应：``owner_token`` 只返回一次，用于撤回自己的内容。 */
export interface CreatedPublicComment extends PublicInteractionComment {
  owner_token: string;
}

export interface CreatedPublicMedia extends PublicInteractionMedia {
  owner_token: string;
}

export interface AdminInteractionQueue {
  stats: {
    pending_media: number;
    approved_media: number;
    rejected_media: number;
    total_media: number;
    comments: number;
    pinned_comments: number;
  };
  status: string;
  media: PublicInteractionMedia[];
  comments: PublicInteractionComment[];
}

const INTERACTION_ERROR_TEXT: Record<string, string> = {
  mirror_read_only: '当前为只读镜像站，暂不接受新的互动投稿。',
  moderator_role_required: '该操作需要机构审核员或管理员权限。',
  comment_pin_forbidden: '置顶需要机构审核员权限，或只能置顶自己的留言。',
  comment_delete_forbidden: '只能撤回自己发布的留言，或联系机构审核员处理。',
  media_delete_forbidden: '只能撤回自己上传的影像，或联系机构审核员处理。',
  unsupported_media_type: '仅支持 JPG / PNG / WebP 图片或 MP4 / WebM / MOV 视频，且文件内容需与格式一致。',
  file_too_large: '图片需小于 8MB，视频需小于 30MB。',
  empty_file: '文件为空，请重新选择。',
  invalid_media_kind: '影像类型无效，请选择照片或视频。',
  invalid_panda_id: '档案编号无效，无法保存互动内容。',
  comment_not_found: '这条留言已不存在。',
  media_not_found: '这条影像已不存在。',
};

function interactionErrorText(detail: string, status: number): string {
  const mapped = INTERACTION_ERROR_TEXT[detail];
  if (mapped) return mapped;
  if (status === 403) return '当前操作需要机构审核权限。';
  return `请求失败（${status}）`;
}

async function requestInteraction<T>(path: string, init: RequestInit = {}): Promise<T> {
  const baseUrl = getApiBaseUrl();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new PublicApiError(0, apiUnavailableMessage(baseUrl));
  }
  if (!response.ok) {
    let detail = '';
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === 'string') detail = payload.detail;
    } catch {
      /* 非 JSON 错误体直接使用状态码文案 */
    }
    throw new PublicApiError(response.status, interactionErrorText(detail, response.status));
  }
  return (await response.json()) as T;
}

function interactionOwnerHeaders(ownerToken?: string): Record<string, string> {
  return ownerToken ? { 'X-Owner-Token': ownerToken } : {};
}

export function fetchPandaInteractions(
  pandaId: string,
  includeIds: string[] = [],
  signal?: AbortSignal,
): Promise<PublicInteractionFeed> {
  const query = new URLSearchParams();
  if (includeIds.length > 0) query.set('include_ids', includeIds.slice(0, 50).join(','));
  const suffix = query.size ? `?${query}` : '';
  return requestInteraction<PublicInteractionFeed>(
    `/api/v1/public/pandas/${encodeURIComponent(pandaId)}/interactions${suffix}`,
    { headers: { Accept: 'application/json' }, signal },
  );
}

export function submitPublicComment(
  pandaId: string,
  input: { author?: string; body: string; tag?: string },
): Promise<CreatedPublicComment> {
  return requestInteraction<CreatedPublicComment>(
    `/api/v1/public/pandas/${encodeURIComponent(pandaId)}/comments`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ author: input.author ?? '', body: input.body, tag: input.tag ?? '' }),
    },
  );
}

export function likePublicComment(
  commentId: string,
  liked?: boolean,
): Promise<PublicInteractionComment> {
  return requestInteraction<PublicInteractionComment>(
    `/api/v1/public/comments/${encodeURIComponent(commentId)}/like`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(liked === undefined ? {} : { liked }),
    },
  );
}

export function pinPublicComment(
  commentId: string,
  ownerToken?: string,
): Promise<PublicInteractionComment> {
  return requestInteraction<PublicInteractionComment>(
    `/api/v1/public/comments/${encodeURIComponent(commentId)}/pin`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', ...interactionOwnerHeaders(ownerToken) },
    },
  );
}

export function deletePublicComment(
  commentId: string,
  ownerToken?: string,
): Promise<{ deleted: boolean; id: string }> {
  return requestInteraction<{ deleted: boolean; id: string }>(
    `/api/v1/public/comments/${encodeURIComponent(commentId)}`,
    {
      method: 'DELETE',
      headers: { Accept: 'application/json', ...interactionOwnerHeaders(ownerToken) },
    },
  );
}

export function uploadPublicMedia(
  pandaId: string,
  input: {
    file: File;
    kind: PublicMediaKind;
    title?: string;
    caption?: string;
    author?: string;
    shotDate?: string;
  },
): Promise<CreatedPublicMedia> {
  const form = new FormData();
  form.set('kind', input.kind);
  form.set('title', input.title ?? '');
  form.set('caption', input.caption ?? '');
  form.set('author', input.author ?? '');
  form.set('shot_date', input.shotDate ?? '');
  form.set('file', input.file, input.file.name);
  return requestInteraction<CreatedPublicMedia>(
    `/api/v1/public/pandas/${encodeURIComponent(pandaId)}/media`,
    { method: 'POST', headers: { Accept: 'application/json' }, body: form },
  );
}

export function likePublicMedia(
  mediaId: string,
  liked?: boolean,
): Promise<PublicInteractionMedia> {
  return requestInteraction<PublicInteractionMedia>(
    `/api/v1/public/media/${encodeURIComponent(mediaId)}/like`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(liked === undefined ? {} : { liked }),
    },
  );
}

export function deletePublicMedia(
  mediaId: string,
  ownerToken?: string,
): Promise<{ deleted: boolean; id: string }> {
  return requestInteraction<{ deleted: boolean; id: string }>(
    `/api/v1/public/media/${encodeURIComponent(mediaId)}`,
    {
      method: 'DELETE',
      headers: { Accept: 'application/json', ...interactionOwnerHeaders(ownerToken) },
    },
  );
}

// ------------------------------ 审核队列 ---------------------------------

function adminInteractionHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const trimmed = (token ?? '').trim();
  if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
  return headers;
}

export function fetchAdminInteractions(
  token?: string | null,
  status: 'all' | 'pending' | 'approved' | 'rejected' = 'all',
  signal?: AbortSignal,
): Promise<AdminInteractionQueue> {
  return requestInteraction<AdminInteractionQueue>(
    `/api/v1/admin/interactions?status=${status}`,
    { headers: adminInteractionHeaders(token), signal },
  );
}

export function reviewAdminInteractionMedia(
  token: string | null | undefined,
  mediaId: string,
  decision: 'approve' | 'reject',
  reviewNote = '',
): Promise<PublicInteractionMedia> {
  return requestInteraction<PublicInteractionMedia>(
    `/api/v1/admin/interactions/media/${encodeURIComponent(mediaId)}/review`,
    {
      method: 'POST',
      headers: adminInteractionHeaders(token),
      body: JSON.stringify({ decision, review_note: reviewNote }),
    },
  );
}

export function moderateAdminInteractionComment(
  token: string | null | undefined,
  commentId: string,
  decision: 'approve' | 'hide' | 'pin' | 'unpin',
): Promise<PublicInteractionComment> {
  return requestInteraction<PublicInteractionComment>(
    `/api/v1/admin/interactions/comments/${encodeURIComponent(commentId)}/moderate`,
    {
      method: 'POST',
      headers: adminInteractionHeaders(token),
      body: JSON.stringify({ decision }),
    },
  );
}
