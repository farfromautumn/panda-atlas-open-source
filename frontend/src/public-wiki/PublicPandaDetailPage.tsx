import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  BookOpen,
  Camera,
  ChevronLeft,
  ChevronRight,
  Clock3,
  ExternalLink,
  Film,
  Heart,
  HeartHandshake,
  Images,
  MapPin,
  MessageSquare,
  PenSquare,
  Pin,
  Plus,
  Sparkles,
  Sprout,
  ThumbsUp,
  Trash2,
  Upload,
  Users,
  Video,
  X,
} from 'lucide-react';
import { FamilyStarGraph, GlobalFamilyGraphCanvas } from './GlobalFamilyGraphCanvas';
import {
  deletePublicComment,
  deletePublicMedia,
  fetchPandaDetail,
  fetchPandaInteractions,
  lifeStatusLabel,
  likePublicComment,
  likePublicMedia,
  locationSuffixLabel,
  pinPublicComment,
  publicMediaUrl,
  publicVideoUrl,
  submitPublicComment,
  uploadPublicMedia,
  type PublicDetail,
  type PublicFamilyGraph,
  type PublicGlobalGraphEdge,
  type PublicGlobalGraphNode,
  type PublicGlobalGraphResponse,
  type PublicGraphNode,
  type PublicInteractionComment,
  type PublicInteractionMedia,
  type PublicMediaStatus,
  type PublicParkPanda,
} from './publicApi';

const FOLLOW_STORAGE_KEY = 'pw_followed_pandas';
const COMMENT_OWNER_STORAGE_PREFIX = 'pw_comment_owner_tokens_v1:';
const MEDIA_OWNER_STORAGE_PREFIX = 'pw_media_owner_tokens_v1:';

interface MergedPhotoItem {
  key: string;
  id?: string;
  resolvedUrl: string;
  isCover: boolean;
  isLocal: boolean;
  /** 访客投稿的审核状态；官方影像为 undefined。 */
  reviewStatus?: PublicMediaStatus;
  ownerToken?: string;
  title?: string;
  caption?: string;
  author?: string;
  shotDate?: string;
  likes?: number;
  liked?: boolean;
}

interface MergedVideoItem {
  key: string;
  id?: string;
  resolvedUrl: string;
  posterUrl?: string;
  isLocal: boolean;
  reviewStatus?: PublicMediaStatus;
  ownerToken?: string;
  title: string;
  caption?: string;
  author?: string;
  shotDate?: string;
  likes?: number;
  liked?: boolean;
}


function loadFollowedIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(FOLLOW_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function saveFollowedIds(ids: Set<string>): void {
  try {
    window.localStorage.setItem(FOLLOW_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore storage write errors in restricted browsing modes.
  }
}

/**
 * 只保存「条目 id -> 一次性撤回令牌」的轻量映射，正文与文件都在服务端，
 * 换浏览器后依然能读回全部已公开内容。
 */
function readOwnerTokens(prefix: string, pandaId: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(`${prefix}${pandaId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const tokens: Record<string, string> = {};
    Object.entries(parsed as Record<string, unknown>).forEach(([key, value]) => {
      if (typeof value === 'string' && value) tokens[key] = value;
    });
    return tokens;
  } catch {
    return {};
  }
}

function writeOwnerTokens(prefix: string, pandaId: string, tokens: Record<string, string>): void {
  try {
    window.localStorage.setItem(`${prefix}${pandaId}`, JSON.stringify(tokens));
  } catch {
    // Ignore storage write errors; the token only affects local withdraw ability.
  }
}

function sortInteractionComments(list: PublicInteractionComment[]): PublicInteractionComment[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.created_at.localeCompare(a.created_at);
  });
}

function mediaStatusLabel(status?: PublicMediaStatus): string {
  if (status === 'approved') return '游客共创 · 已审核';
  if (status === 'rejected') return '机构已退回';
  return '待机构审核';
}


function navigateToPanda(id: string) {
  window.location.hash = `#/panda/${encodeURIComponent(id)}`;
}

function formatUpdatedAt(value?: string | null): string {
  if (!value) return '暂未记录';
  const match = String(value).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (match) {
    const [, year, month, day] = match;
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? '暂未记录' : parsed.toISOString().slice(0, 10);
}

function formatCommentTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '刚刚';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function formatRegionText(detail: PublicDetail): string {
  const h = detail.region_hierarchy;
  if (h) {
    const parts = [h.province, h.city, h.county, h.township, h.zoo || h.village || h.community]
      .filter((item): item is string => Boolean(item && item.trim()));
    if (parts.length > 0) return parts.join(' · ');
  }
  if (detail.region_name) return detail.region_name;
  if (detail.location) return detail.location;
  if (detail.area_type === '4') return '熊猫天堂（档案记录已故）';
  return '待考';
}

const SECTION_NAV: Array<{ id: string; label: string }> = [
  { id: 'sec-bio', label: '个体小传' },
  { id: 'sec-media', label: '影像档案' },
  { id: 'sec-people', label: '它身边的人' },
  { id: 'sec-timeline', label: '成长足迹' },
  { id: 'sec-family', label: '家族关系' },
];

const RELATION_LABEL: Record<PublicGraphNode['relation'], string> = {
  center: '当前个体',
  parent: '父母',
  sibling: '同胞',
  child: '子女',
  grandparent: '祖父母',
};

const RELATION_CLUSTER: Record<PublicGraphNode['relation'], number> = {
  center: 1,
  parent: 2,
  sibling: 3,
  child: 4,
  grandparent: 5,
};

/**
 * Converts the per-panda kinship payload into the same node/edge shape the
 * whole-library star map consumes, so both views share one renderer.
 */
function buildEgoStarGraph(
  family: PublicFamilyGraph,
  includeSecondHop: boolean,
): PublicGlobalGraphResponse {
  const visibleNodes = family.nodes.filter(
    (node) => includeSecondHop || node.relation !== 'grandparent',
  );
  const visibleIds = new Set(visibleNodes.map((node) => node.id));
  const visibleEdges = family.edges.filter(
    (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
  );

  const degree = new Map<string, number>();
  visibleEdges.forEach((edge) => {
    degree.set(edge.source, (degree.get(edge.source) || 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) || 0) + 1);
  });

  const nodes: PublicGlobalGraphNode[] = visibleNodes.map((node) => ({
    id: node.id,
    name: node.name,
    studbook_id: node.studbook_id,
    gender: node.gender,
    life_status: node.life_status,
    birth_year: null,
    institution: null,
    kinship_count: degree.get(node.id) || 0,
    cluster_id: RELATION_CLUSTER[node.relation],
    cluster_size: visibleNodes.length,
    photo_url: node.photo_url ?? null,
    relation_label: RELATION_LABEL[node.relation],
  }));

  const edges: PublicGlobalGraphEdge[] = visibleEdges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    relation: edge.relation,
    role: RELATION_LABEL[edge.relation],
  }));

  return {
    nodes,
    edges,
    stats: {
      total_nodes: nodes.length,
      connected_nodes: new Set(edges.flatMap((edge) => [edge.source, edge.target])).size,
      isolated_nodes: 0,
      total_edges: edges.length,
      rendered_edges: edges.length,
      cluster_count: new Set(nodes.map((node) => node.cluster_id)).size,
      top_clusters: [],
    },
  };
}

const COMMENT_TAGS = ['#现场打卡', '#祝福健康', '#科普补充', '#可爱日常'] as const;

const SectionTitle: React.FC<{ index: string; title: string; aside?: React.ReactNode }> = ({
  index, title, aside,
}) => (
  <div className="pw-section-heading">
    <span className="pw-section-index">{index}</span>
    <h2>{title}</h2>
    {aside && <div className="pw-section-aside">{aside}</div>}
  </div>
);

const InitialAvatar: React.FC<{ name: string; photoUrl?: string | null; className: string }> = ({
  name,
  photoUrl,
  className,
}) => {
  const [broken, setBroken] = useState(false);
  const showPhoto = Boolean(photoUrl) && !broken;
  return (
    <span className={className} aria-hidden="true">
      {showPhoto ? (
        <img src={photoUrl as string} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
      ) : (
        <span className="pw-avatar-initial">{name.trim().slice(0, 1) || '熊'}</span>
      )}
    </span>
  );
};

const ParkCard: React.FC<{ panda: PublicParkPanda }> = ({ panda }) => {
  const legacyId = panda.legacy_panda_id;
  return (
    <a
      className="pw-park-card"
      href={`#/panda/${encodeURIComponent(legacyId)}`}
      title={`打开 ${panda.name} 的公开档案`}
    >
      <InitialAvatar
        name={panda.name}
        photoUrl={panda.photo_url ? publicMediaUrl(panda.photo_url) : null}
        className="pw-park-avatar"
      />
      <span className="pw-park-name">{panda.name}</span>
      <span className="pw-park-studbook">{panda.studbook_id ? `谱系号 #${panda.studbook_id}` : '谱系号待考'}</span>
    </a>
  );
};

const DetailSkeleton: React.FC = () => (
  <div className="pw-detail" aria-busy="true">
    <div className="pw-detail-hero pw-detail-hero-v2">
      <div className="pw-skeleton pw-detail-photo" />
      <div>
        <div className="pw-skeleton pw-skeleton-line" style={{ width: '35%' }} />
        <div className="pw-skeleton pw-skeleton-title" />
        <div className="pw-skeleton pw-skeleton-line" style={{ width: '75%' }} />
        <div className="pw-skeleton pw-skeleton-line" style={{ width: '55%' }} />
      </div>
    </div>
    <p className="pw-muted" role="status">正在打开档案…</p>
  </div>
);

export const PublicPandaDetailPage: React.FC<{ pandaId: string; initialSection?: string }> = ({
  pandaId,
  initialSection,
}) => {
  const [detail, setDetail] = useState<PublicDetail | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading');
  const [brokenUrls, setBrokenUrls] = useState<Set<string>>(new Set());
  const [activeSection, setActiveSection] = useState<string>('sec-bio');
  const [bioExpanded, setBioExpanded] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [followed, setFollowed] = useState(false);
  const [contributeOpen, setContributeOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [showSecondHop, setShowSecondHop] = useState(false);

  // 访客互动：评论与影像全部存在服务端，本机只保留一次性撤回令牌
  const [comments, setComments] = useState<PublicInteractionComment[]>([]);
  const [mediaItems, setMediaItems] = useState<PublicInteractionMedia[]>([]);
  const [commentOwners, setCommentOwners] = useState<Record<string, string>>({});
  const [mediaOwners, setMediaOwners] = useState<Record<string, string>>({});
  const [likedCommentIds, setLikedCommentIds] = useState<Set<string>>(new Set<string>());
  const [likedMediaIds, setLikedMediaIds] = useState<Set<string>>(new Set<string>());
  const [interactionError, setInteractionError] = useState('');
  const [interactionsLoading, setInteractionsLoading] = useState(true);
  const detailRequest = useRef<AbortController | null>(null);
  const [commentSubmitting, setCommentSubmitting] = useState(false);

  // Upload modal state
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadKind, setUploadKind] = useState<'photo' | 'video'>('video');
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState<string>('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadAuthor, setUploadAuthor] = useState('');
  const [uploadShotDate, setUploadShotDate] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploadSubmitting, setUploadSubmitting] = useState(false);

  // Comment composer state
  const [commentAuthor, setCommentAuthor] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [commentTag, setCommentTag] = useState<string>('');

  useEffect(() => {
    const controller = new AbortController();
    detailRequest.current = controller;
    const { signal } = controller;
    setStatus('loading');
    setDetail(null);
    setBrokenUrls(new Set());
    setBioExpanded(false);
    setLightboxIndex(null);
    setContributeOpen(false);
    setUploadOpen(false);
    setCommentsOpen(false);
    setShowSecondHop(false);
    setActiveSection('sec-bio');
    setComments([]);
    setMediaItems([]);
    setInteractionError('');
    setInteractionsLoading(true);
    setCommentSubmitting(false);
    setMediaOwners({});
    setCommentOwners({});
    fetchPandaDetail(pandaId, signal)
      .then((response) => {
        if (signal.aborted) return;
        const canonicalKey = response.legacy_panda_id;
        const owners = readOwnerTokens(MEDIA_OWNER_STORAGE_PREFIX, canonicalKey);
        setMediaOwners(owners);
        setCommentOwners(readOwnerTokens(COMMENT_OWNER_STORAGE_PREFIX, canonicalKey));
        setDetail(response);
        setFollowed(loadFollowedIds().has(canonicalKey));
        setStatus('ready');
        fetchPandaInteractions(canonicalKey, Object.keys(owners), signal)
          .then((feed) => {
            if (signal.aborted) return;
            setComments(sortInteractionComments(feed.comments));
            setMediaItems(feed.media);
          })
          .catch(() => {
            if (signal.aborted) return;
            setInteractionError('社区留言与影像暂时无法加载，请稍后刷新重试。');
          })
          .finally(() => { if (!signal.aborted) setInteractionsLoading(false); });
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const missing = error instanceof Error && 'status' in error
          && (error as { status?: number }).status === 404;
        setStatus(missing ? 'missing' : 'error');
      });
    return () => controller.abort();
  }, [pandaId]);

  useEffect(() => {
    if (!uploadPreviewUrl) return;
    return () => URL.revokeObjectURL(uploadPreviewUrl);
  }, [uploadPreviewUrl]);

  const officialPhotos: MergedPhotoItem[] = (detail?.gallery ?? []).map((item) => ({
    key: `off-${item.url}`,
    resolvedUrl: publicMediaUrl(item.url),
    isCover: item.is_cover,
    isLocal: false,
  }));
  const visitorPhotoItems: MergedPhotoItem[] = mediaItems
    .filter((item) => item.kind === 'photo')
    .map((item) => ({
      key: `vis-${item.id}`,
      id: item.id,
      resolvedUrl: publicMediaUrl(item.url),
      isCover: false,
      isLocal: true,
      reviewStatus: item.status,
      ownerToken: mediaOwners[item.id],
      title: item.title,
      caption: item.caption ?? undefined,
      author: item.author,
      shotDate: item.shot_date ?? undefined,
      likes: item.likes,
    }));
  const mergedPhotos: MergedPhotoItem[] =
    officialPhotos.length > 0
      ? [officialPhotos[0], ...visitorPhotoItems, ...officialPhotos.slice(1)]
      : visitorPhotoItems;

  useEffect(() => {
    if (lightboxIndex === null && !contributeOpen && !uploadOpen && !commentsOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLightboxIndex(null);
        setContributeOpen(false);
        setCommentsOpen(false);
        closeUploadModal();
        return;
      }
      if (lightboxIndex !== null && mergedPhotos.length > 0) {
        if (event.key === 'ArrowRight') {
          setLightboxIndex((prev) => (prev === null ? 0 : (prev + 1) % mergedPhotos.length));
        } else if (event.key === 'ArrowLeft') {
          setLightboxIndex((prev) => (prev === null ? 0 : (prev - 1 + mergedPhotos.length) % mergedPhotos.length));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIndex, contributeOpen, uploadOpen, commentsOpen, mergedPhotos.length]);

  const egoStarGraph = React.useMemo(
    () => (detail?.family_graph
      ? buildEgoStarGraph(detail.family_graph, showSecondHop)
      : null),
    [detail, showSecondHop],
  );

  // 同园伙伴有内容时才加入目录，避免空锚点。
  const sectionNav = React.useMemo(() => {
    const items = [...SECTION_NAV];
    const hasPark = Boolean(detail?.same_park_pandas && detail.same_park_pandas.length > 0);
    if (!hasPark) return items;
    const familyIndex = items.findIndex((item) => item.id === 'sec-family');
    return [
      ...items.slice(0, familyIndex + 1),
      { id: 'sec-park', label: '同园伙伴' },
      ...items.slice(familyIndex + 1),
    ];
  }, [detail]);

  // 目录高亮跟随滚动位置，点击跳转与滚动都能保持一致。
  useEffect(() => {
    if (status !== 'ready') return;
    const onScroll = () => {
      let nearestId = '';
      let nearestDistance = Number.POSITIVE_INFINITY;
      for (const item of sectionNav) {
        const element = document.getElementById(item.id);
        if (!element) continue;
        const distance = Math.abs(element.getBoundingClientRect().top - 120);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestId = item.id;
        }
      }
      if (nearestId) setActiveSection(nearestId);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [status, sectionNav]);

  // 支持从守护者故事 `#/panda/{id}#sec-people` 等深链直接定位章节。
  useEffect(() => {
    if (status !== 'ready' || !initialSection) return;
    const timer = window.setTimeout(() => {
      const element = document.getElementById(initialSection);
      if (!element) return;
      setActiveSection(initialSection);
      element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 320);
    return () => window.clearTimeout(timer);
  }, [status, initialSection]);

  const scrollToSection = (sectionId: string) => {
    setActiveSection(sectionId);
    const element = document.getElementById(sectionId);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const toggleFollow = () => {
    if (!detail) return;
    const next = loadFollowedIds();
    if (next.has(detail.legacy_panda_id)) {
      next.delete(detail.legacy_panda_id);
      setFollowed(false);
    } else {
      next.add(detail.legacy_panda_id);
      setFollowed(true);
    }
    saveFollowedIds(next);
  };

  const markBroken = (url: string) => {
    setBrokenUrls((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  };

  const openUploadModal = (kind: 'photo' | 'video') => {
    setUploadKind(kind);
    setUploadFile(null);
    setUploadPreviewUrl('');
    setUploadTitle('');
    setUploadCaption('');
    setUploadAuthor('');
    setUploadShotDate('');
    setUploadError('');
    setUploadOpen(true);
  };

  const closeUploadModal = () => {
    setUploadOpen(false);
    setUploadFile(null);
    setUploadPreviewUrl('');
    setUploadError('');
  };

  const handleUploadFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploadError('');
    setUploadFile(file);
    setUploadPreviewUrl(URL.createObjectURL(file));
    if (!uploadTitle.trim() && detail) {
      const base = file.name.replace(/\.[^.]+$/, '');
      setUploadTitle(base && base.length <= 24 ? base : `${detail.name} 的日常片段`);
    }
  };

  const handleUploadSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!detail || interactionsLoading || uploadSubmitting) return;
    if (!uploadFile) {
      setUploadError(uploadKind === 'photo' ? '请先选择一张图片。' : '请先选择一个视频文件。');
      return;
    }
    setUploadSubmitting(true);
    setUploadError('');
    const pandaKey = detail.legacy_panda_id;
    const signal = detailRequest.current?.signal;
    try {
      const created = await uploadPublicMedia(pandaKey, {
        file: uploadFile,
        kind: uploadKind,
        title: uploadTitle || `${detail.name} 的日常${uploadKind === 'photo' ? '照片' : '视频'}`,
        caption: uploadCaption,
        author: uploadAuthor,
        shotDate: uploadShotDate,
      });
      const owners = {
        ...readOwnerTokens(MEDIA_OWNER_STORAGE_PREFIX, pandaKey),
        [created.id]: created.owner_token,
      };
      writeOwnerTokens(MEDIA_OWNER_STORAGE_PREFIX, pandaKey, owners);
      if (signal?.aborted) return;
      setMediaOwners(owners);
      setMediaItems((previous) => [created, ...previous]);
      closeUploadModal();
      scrollToSection('sec-media');
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : '上传失败，请稍后重试。');
    } finally {
      setUploadSubmitting(false);
    }
  };

  const handleCommentSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!detail || interactionsLoading || !commentBody.trim() || commentSubmitting) return;
    setCommentSubmitting(true);
    setInteractionError('');
    const pandaKey = detail.legacy_panda_id;
    try {
      const created = await submitPublicComment(pandaKey, {
        author: commentAuthor,
        body: commentBody,
        tag: commentTag,
      });
      const owners = {
        ...readOwnerTokens(COMMENT_OWNER_STORAGE_PREFIX, pandaKey),
        [created.id]: created.owner_token,
      };
      writeOwnerTokens(COMMENT_OWNER_STORAGE_PREFIX, pandaKey, owners);
      setCommentOwners(owners);
      setComments((prev) => sortInteractionComments([created, ...prev]));
      setCommentBody('');
      setCommentTag('');
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '评论发布失败，请稍后重试。');
    } finally {
      setCommentSubmitting(false);
    }
  };

  const handleCommentLike = async (commentId: string) => {
    const liked = likedCommentIds.has(commentId);
    setInteractionError('');
    try {
      const updated = await likePublicComment(commentId, !liked);
      setComments((prev) => prev.map((item) => (item.id === commentId ? updated : item)));
      setLikedCommentIds((prev) => {
        const next = new Set(prev);
        if (liked) next.delete(commentId); else next.add(commentId);
        return next;
      });
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '点赞失败，请稍后重试。');
    }
  };

  const handleCommentPin = async (comment: PublicInteractionComment) => {
    if (!detail) return;
    setInteractionError('');
    try {
      const updated = await pinPublicComment(comment.id, commentOwners[comment.id]);
      setComments((prev) => sortInteractionComments(
        prev.map((item) => (item.id === comment.id ? updated : item)),
      ));
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '置顶失败，请稍后重试。');
    }
  };

  const handleCommentDelete = async (comment: PublicInteractionComment) => {
    if (!detail) return;
    const token = commentOwners[comment.id];
    if (!token) {
      setInteractionError('只能移除自己发布的留言。');
      return;
    }
    setInteractionError('');
    const pandaKey = detail.legacy_panda_id;
    try {
      await deletePublicComment(comment.id, token);
      const owners = { ...readOwnerTokens(COMMENT_OWNER_STORAGE_PREFIX, pandaKey) };
      delete owners[comment.id];
      writeOwnerTokens(COMMENT_OWNER_STORAGE_PREFIX, pandaKey, owners);
      setCommentOwners(owners);
      setComments((prev) => prev.filter((item) => item.id !== comment.id));
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '删除失败，请稍后重试。');
    }
  };

  const handleMediaLike = async (mediaId: string) => {
    const liked = likedMediaIds.has(mediaId);
    setInteractionError('');
    try {
      const updated = await likePublicMedia(mediaId, !liked);
      setMediaItems((prev) => prev.map((item) => (item.id === mediaId
        ? { ...updated, mine: item.mine }
        : item)));
      setLikedMediaIds((prev) => {
        const next = new Set(prev);
        if (liked) next.delete(mediaId); else next.add(mediaId);
        return next;
      });
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '点赞失败，请稍后重试。');
    }
  };

  const handleMediaDelete = async (mediaId: string, ownerToken: string) => {
    if (!detail) return;
    setInteractionError('');
    const pandaKey = detail.legacy_panda_id;
    try {
      await deletePublicMedia(mediaId, ownerToken);
      const owners = { ...readOwnerTokens(MEDIA_OWNER_STORAGE_PREFIX, pandaKey) };
      delete owners[mediaId];
      writeOwnerTokens(MEDIA_OWNER_STORAGE_PREFIX, pandaKey, owners);
      setMediaOwners(owners);
      setMediaItems((prev) => prev.filter((item) => item.id !== mediaId));
    } catch (error) {
      setInteractionError(error instanceof Error ? error.message : '撤回失败，请稍后重试。');
    }
  };

  if (status === 'loading') return <DetailSkeleton />;
  if (status === 'missing' || status === 'error' || !detail) {
    return (
      <div className="pw-state pw-state-page">
        <Sprout size={30} strokeWidth={1.4} />
        <h1>{status === 'missing' ? '未找到这只熊猫的公开档案' : '档案暂时无法加载'}</h1>
        <p className="pw-muted">
          {status === 'missing'
            ? '链接可能已失效，或该熊猫尚未进入公开名录。'
            : '请稍后重试，或先回到名录浏览其他熊猫。'}
        </p>
        <a className="pw-primary-button" href="#/" aria-label="返回熊猫万象">
          <ArrowLeft size={15} /> 返回熊猫万象
        </a>
      </div>
    );
  }

  const statusText = lifeStatusLabel(detail.life_status);
  const locationLabel = locationSuffixLabel(detail.location_label_type, detail.life_status);
  const resolvedCoverUrl = detail.photo_url
    ? publicMediaUrl(detail.photo_url)
    : mergedPhotos[0]?.resolvedUrl || null;
  const showCover = Boolean(resolvedCoverUrl) && !brokenUrls.has(resolvedCoverUrl as string);
  const heroMetaParts = [
    detail.studbook_id ? `谱系号 #${detail.studbook_id}` : '谱系号待考',
    detail.gender || '性别待考',
    detail.age_label || '年龄待考',
  ];
  const heroLead = detail.personality_traits || detail.intro;

  const hasMoreTile = mergedPhotos.length > 6;
  const visiblePhotos = hasMoreTile ? mergedPhotos.slice(0, 5) : mergedPhotos.slice(0, 6);

  const mergedVideos: MergedVideoItem[] = [
    ...mediaItems
      .filter((item) => item.kind === 'video')
      .map((item) => ({
        key: `vid-vis-${item.id}`,
        id: item.id,
        resolvedUrl: publicMediaUrl(item.url),
        isLocal: true,
        reviewStatus: item.status,
        ownerToken: mediaOwners[item.id],
        title: item.title,
        caption: item.caption ?? undefined,
        author: item.author,
        shotDate: item.shot_date ?? undefined,
        likes: item.likes,
        liked: likedMediaIds.has(item.id),
      })),
    ...(detail.videos ?? []).map((v) => ({
      key: `vid-off-${v.url}`,
      resolvedUrl: publicVideoUrl(v.url),
      posterUrl: showCover ? (resolvedCoverUrl as string) : undefined,
      isLocal: false,
      title: v.title,
      author: '机构授权档案',
    })),
  ];

  const rawBio = detail.biography || '';
  const shouldClampBio = rawBio.length > 380 && !bioExpanded;
  const displayedBio = shouldClampBio ? `${rawBio.slice(0, 380).trimEnd()}…` : rawBio;

  const archiveFields: Array<[string, React.ReactNode]> = [
    ['谱系号', detail.studbook_id || '待考'],
    ['性别', detail.gender || '待考'],
    ['出生日期', detail.birth_date || '待考'],
    ['年龄 / 享年', detail.age_label || '待考'],
    ['生命状态', statusText],
    ['出生地', detail.birth_place || '待考'],
    ['祖籍', detail.ancestral_place || '待考'],
    [
      detail.area_type_label && detail.area_type !== '4' ? `所属区域（${detail.area_type_label}）` : '所属区域',
      formatRegionText(detail),
    ],
    ['所属家族', detail.family_name || '待考'],
    [
      '生活类型',
      detail.is_wild === true ? '野生个体' : detail.is_wild === false ? '圈养个体' : '待考',
    ],
    ['已收录亲属', `${detail.kinship_count} 位`],
    ['资料更新', formatUpdatedAt(detail.updated_at)],
  ];

  const keeperPrimary = detail.people_mentions ?? [];
  const relatedSecondary = keeperPrimary.length > 1 ? keeperPrimary.slice(1) : [];
  const parkPandas = (detail.same_park_pandas ?? [])
    .map((panda) => ({
      ...panda,
      legacy_panda_id: panda.legacy_panda_id || (panda as { id?: string }).id || '',
    }))
    .filter((panda): panda is PublicParkPanda => Boolean(panda && panda.legacy_panda_id));
  const parkTotal = typeof detail.same_park_total === 'number' ? detail.same_park_total : parkPandas.length;

  return (
    <div className="pw-detail">
      <div className="pw-detail-topbar">
        <a className="pw-back-link" href="#/" aria-label="返回熊猫万象">
          <ArrowLeft size={15} /> 返回熊猫万象
        </a>
        <span className={`pw-eyebrow-pill pw-status-${detail.life_status}`}>
          个体档案 · {statusText}
        </span>
      </div>

      <header className="pw-detail-hero pw-detail-hero-v2">
        <div className="pw-detail-photo-frame pw-detail-cover">
          {showCover ? (
            <button
              type="button"
              className="pw-cover-trigger"
              onClick={() => setLightboxIndex(0)}
              aria-label={`查看大图相册（共 ${mergedPhotos.length || 1} 张）`}
            >
              <img
                src={resolvedCoverUrl as string}
                alt={`${detail.name} 的照片`}
                onError={() => markBroken(resolvedCoverUrl as string)}
              />
              {mergedPhotos.length > 1 && (
                <span className="pw-cover-count-badge">
                  <Images size={13} />
                  共 {mergedPhotos.length} 张影像
                </span>
              )}
            </button>
          ) : (
            <div className="pw-detail-photo-placeholder" role="status">
              <Sprout size={44} strokeWidth={1.2} />
              <span>暂无已授权照片</span>
              <small>欢迎在下方影像区分享第一张照片</small>
            </div>
          )}
        </div>

        <div className="pw-detail-intro">
          <div className="pw-detail-heading-row">
            <h1 className="pw-detail-name">{detail.name}</h1>
            <span className={`pw-hero-status-pill pw-status-${detail.life_status}`}>{statusText}</span>
            {detail.family_name && <span className="pw-family-chip">{detail.family_name}</span>}
          </div>

          <p className="pw-detail-meta-line">{heroMetaParts.join(' · ')}</p>

          {detail.aliases.length > 0 && (
            <p className="pw-detail-aliases">别名 / 曾用名：{detail.aliases.join('、')}</p>
          )}

          <p className="pw-detail-location">
            <MapPin size={16} />
            <span>
              {detail.location || '地点待考'}
              <em>（{locationLabel}）</em>
            </span>
            {detail.country && <span className="pw-country-pill">{detail.country}</span>}
            {detail.institution_official_url ? (
              <a
                className="pw-official-link"
                href={detail.institution_official_url}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={12} aria-hidden="true" />
                机构官网
              </a>
            ) : (
              <span className="pw-official-missing">暂未收录官网</span>
            )}
            {detail.is_wild !== null && detail.is_wild !== undefined && (
              <span className="pw-wild-chip">{detail.is_wild ? '野生' : '圈养'}</span>
            )}
          </p>

          {heroLead && <p className="pw-detail-lead">{heroLead}</p>}

          <div className="pw-detail-actions">
            <button
              type="button"
              className={followed ? 'pw-action-pill pw-action-pill-active' : 'pw-action-pill'}
              aria-pressed={followed}
              onClick={toggleFollow}
            >
              <Heart size={14} fill={followed ? 'currentColor' : 'none'} />
              {followed ? '已关注熊猫' : '关注熊猫'}
            </button>
            <button
              type="button"
              className="pw-action-pill pw-action-pill-comment"
              aria-haspopup="dialog"
              aria-expanded={commentsOpen}
              onClick={() => setCommentsOpen(true)}
            >
              <MessageSquare size={14} />
              评论互动（{comments.length}）
            </button>
            <button
              type="button"
              className="pw-action-pill"
              onClick={() => setContributeOpen(true)}
            >
              <PenSquare size={14} />
              补充资料
            </button>
            {followed && <span className="pw-action-note">已保存在本地浏览关注列表</span>}
          </div>
        </div>
      </header>

      <nav className="pw-detail-subnav" aria-label="档案目录">
        {sectionNav.map((item) => (
          <button
            key={item.id}
            type="button"
            className={activeSection === item.id ? 'pw-subnav-btn pw-subnav-active' : 'pw-subnav-btn'}
            onClick={() => scrollToSection(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <section id="sec-bio" className="pw-section">
        <SectionTitle index="01" title="个体小传与档案" aside="来源：已审核发布的机构档案与原库字段" />

        <dl className="pw-archive-grid">
          {archiveFields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>

        {detail.reference_material.length > 0 && (
          <p className="pw-provenance pw-archive-ref">
            参考来源：{detail.reference_material.join(' · ')}
          </p>
        )}

        {detail.personality_traits && (
          <article className="pw-traits-card">
            <div className="pw-traits-header">
              <Sparkles size={15} />
              <h3>性格特点</h3>
              <span className="pw-source-pill">原库性格记录</span>
            </div>
            <p>{detail.personality_traits}</p>
          </article>
        )}

        {(detail.biography_sections.length > 0 || rawBio) && (
          <article className="pw-bio-card">
            <div className="pw-bio-header">
              <h3>熊猫小传</h3>
              <span className="pw-source-pill">原库小传 · 确定性脱敏清洗</span>
            </div>
            {detail.biography_sections.length > 0 ? (
              <div className="pw-bio-sections">
                {detail.biography_sections.map((section, idx) => (
                  <div key={`${section.title}-${idx}`} className="pw-bio-subblock">
                    <h4>{section.title}</h4>
                    <p>{section.body}</p>
                  </div>
                ))}
              </div>
            ) : (
              <>
                <div className="pw-bio-prose">
                  {displayedBio.split(/\n+/).filter(Boolean).map((para, idx) => (
                    <p key={idx}>{para}</p>
                  ))}
                </div>
                {rawBio.length > 380 && (
                  <button
                    type="button"
                    className="pw-bio-toggle"
                    onClick={() => setBioExpanded((prev) => !prev)}
                  >
                    {bioExpanded ? '收起完整小传' : '展开完整小传'}
                  </button>
                )}
              </>
            )}
          </article>
        )}
      </section>

      <section id="sec-media" className="pw-section">
        <SectionTitle
          index="02"
          title="影像档案"
          aside={
            <div className="pw-media-aside">
              <span>
                共 {mergedPhotos.length} 张照片 · {mergedVideos.length} 段视频
              </span>
              <button
                type="button"
                className="pw-inline-cta-btn"
                onClick={() => openUploadModal('photo')}
              >
                <Plus size={13} /> 上传照片 / 视频
              </button>
            </div>
          }
        />

        {interactionError && !commentsOpen && (
          <p className="pw-upload-error" role="alert">{interactionError}</p>
        )}

        {mergedPhotos.length > 0 ? (
          <div className="pw-gallery-grid">
            {visiblePhotos.map((photo, index) => {
              const failed = brokenUrls.has(photo.resolvedUrl);
              return (
                <div key={photo.key} className="pw-gallery-card">
                  <button
                    type="button"
                    className="pw-gallery-tile"
                    onClick={() => setLightboxIndex(index)}
                    aria-label={`查看 ${detail.name} 第 ${index + 1} 张照片`}
                  >
                    {!failed ? (
                      <img
                        src={photo.resolvedUrl}
                        alt={photo.title || `${detail.name} 影像 ${index + 1}`}
                        decoding="sync"
                        onError={() => markBroken(photo.resolvedUrl)}
                      />
                    ) : (
                      <div className="pw-gallery-tile-fallback">
                        <Sprout size={24} />
                        <span>影像暂不可用</span>
                      </div>
                    )}
                    {photo.isCover && (
                      <span className="pw-gallery-cover-tag" aria-label="主图封面">
                        <Bookmark size={12} fill="currentColor" />
                      </span>
                    )}
                    {photo.isLocal && (
                      <span className="pw-gallery-preview-tag">{mediaStatusLabel(photo.reviewStatus)}</span>
                    )}
                  </button>
                  {photo.isLocal && photo.id && (
                    <div className="pw-gallery-local-bar">
                      <span className="pw-gallery-local-title">{photo.title || '游客分享'}</span>
                      <div className="pw-gallery-local-actions">
                        <button
                          type="button"
                          onClick={() => void handleMediaLike(photo.id as string)}
                          aria-label="点赞照片"
                        >
                          <ThumbsUp size={12} /> {photo.likes || 0}
                        </button>
                        {photo.ownerToken && (
                          <button
                            type="button"
                            onClick={() => void handleMediaDelete(photo.id as string, photo.ownerToken as string)}
                            aria-label="撤回自己的投稿"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {hasMoreTile && (
              <button
                type="button"
                className="pw-gallery-tile pw-gallery-more-tile"
                onClick={() => setLightboxIndex(0)}
                aria-label={`查看全部 ${mergedPhotos.length} 张影像`}
              >
                <Images size={24} strokeWidth={1.6} />
                <strong>查看全部影像</strong>
                <span>共 {mergedPhotos.length} 张</span>
              </button>
            )}
          </div>
        ) : (
          <div className="pw-state pw-media-empty-cta">
            <Sprout size={26} strokeWidth={1.4} />
            <p>暂无已授权公开照片</p>
            <p className="pw-muted">可点击本区右上角「+ 上传照片 / 视频」补充首张照片。</p>
          </div>
        )}

        <div className="pw-video-block">
          <div className="pw-video-heading">
            <Video size={16} />
            <h3>视频动态（支持多条视频）</h3>
            <span className="pw-source-pill">
              {mergedVideos.length > 0 ? `${mergedVideos.length} 条可播视频` : '等待游客共创'}
            </span>
          </div>

          {mergedVideos.length > 0 ? (
            <div className="pw-xhs-video-grid">
              {mergedVideos.map((video) => (
                <article key={video.key} className="pw-xhs-card">
                  <div className="pw-xhs-media">
                    <video
                      controls
                      preload="metadata"
                      playsInline
                      src={video.resolvedUrl}
                      poster={video.posterUrl}
                    />
                    <span className={video.isLocal ? 'pw-xhs-badge pw-xhs-badge-preview' : 'pw-xhs-badge'}>
                      {video.isLocal ? mediaStatusLabel(video.reviewStatus) : '原库授权影像'}
                    </span>
                  </div>
                  <div className="pw-xhs-body">
                    <strong className="pw-xhs-title">{video.title}</strong>
                    {video.caption && <p className="pw-xhs-caption">{video.caption}</p>}
                    <div className="pw-xhs-meta">
                      <span>
                        {video.author || '机构档案'}
                        {video.shotDate ? ` · ${video.shotDate}` : ''}
                      </span>
                      {video.isLocal && video.id && (
                        <div className="pw-xhs-card-actions">
                          <button
                            type="button"
                            className={video.liked ? 'pw-mini-pill pw-mini-pill-active' : 'pw-mini-pill'}
                            onClick={() => void handleMediaLike(video.id as string)}
                          >
                            <ThumbsUp size={12} /> {video.likes || 0}
                          </button>
                          {video.ownerToken && (
                            <button
                              type="button"
                              className="pw-mini-pill"
                              onClick={() => void handleMediaDelete(video.id as string, video.ownerToken as string)}
                            >
                              <Trash2 size={12} /> 撤回
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <p className="pw-muted mt-2 text-[12.5px]">
              暂无公开视频动态，可点击本区右上角「+ 上传照片 / 视频」补充（支持 MP4 / WebM / MOV）。
            </p>
          )}
        </div>
      </section>

      <section id="sec-people" className="pw-section">
        <SectionTitle index="03" title="它身边的人" aside="仅展示原文明确提及的人物记录 · 零编造" />
        <div className="pw-people-grid">
          <article className="pw-people-card">
            <div className="pw-people-card-head">
              <BookOpen size={17} />
              <h3>奶爸 / 奶妈</h3>
            </div>
            {keeperPrimary.length > 0 ? (
              <ul className="pw-people-mentions">
                {keeperPrimary.map((item, idx) => (
                  <li key={`${item.label}-${idx}`}>
                    <div className="pw-mention-meta">
                      <strong>{item.label}</strong>
                      <span>{item.source_label}</span>
                    </div>
                    <p>{item.excerpt}</p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pw-people-empty">有资料时展示</p>
            )}
          </article>

          <article className="pw-people-card">
            <div className="pw-people-card-head">
              <Users size={17} />
              <h3>相关人物</h3>
            </div>
            {relatedSecondary.length > 0 ? (
              <ul className="pw-people-mentions">
                {relatedSecondary.map((item, idx) => (
                  <li key={`${item.label}-${idx}`}>
                    <div className="pw-mention-meta">
                      <strong>{item.label}</strong>
                      <span>{item.role}</span>
                    </div>
                    <p>{item.excerpt}</p>
                  </li>
                ))}
              </ul>
            ) : keeperPrimary.length === 1 ? (
              <p className="pw-people-empty">其余人物有资料时展示</p>
            ) : (
              <p className="pw-people-empty">有资料时展示</p>
            )}
          </article>

          <article className="pw-people-card">
            <div className="pw-people-card-head">
              <Film size={17} />
              <h3>相关作品</h3>
            </div>
            {detail.related_works.length > 0 ? (
              <ul className="pw-people-mentions">
                {detail.related_works.map((work, idx) => (
                  <li key={idx}>
                    <strong>{work.title}</strong>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pw-people-empty">有资料时展示</p>
            )}
          </article>
        </div>
      </section>

      <section id="sec-timeline" className="pw-section">
        <SectionTitle index="04" title="成长足迹" aside={`${detail.timeline.length} 条记录`} />
        {detail.timeline.length > 0 ? (
          <ol className="pw-timeline pw-timeline-numbered">
            {detail.timeline.map((item, index) => (
              <li key={`${item.date ?? 'unknown'}-${index}`}>
                <span className="pw-timeline-num" aria-hidden="true">{index + 1}</span>
                <div className="pw-timeline-date">
                  <Clock3 size={13} />
                  <span>{item.date_label}</span>
                </div>
                <div className="pw-timeline-body">
                  <div className="pw-timeline-title">
                    <h3>{item.title}</h3>
                    <span className="pw-source-pill">{item.source_label}</span>
                  </div>
                  <p>{item.description}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="pw-state">
            <p>暂未收录这只熊猫的时间线记录。</p>
          </div>
        )}

        {detail.stories.length > 0 && (
          <div className="pw-stories-subblock">
            <h3 className="pw-subblock-title">成长记录与生平片段</h3>
            <div className="pw-story-grid">
              {detail.stories.map((story, index) => (
                <article key={index} className="pw-story-card">
                  <span className="pw-story-tag">{story.source_label}</span>
                  <h4>{story.title}</h4>
                  <p>{story.body}</p>
                </article>
              ))}
            </div>
          </div>
        )}
      </section>

      <section id="sec-family" className="pw-section">
        <SectionTitle
          index="05"
          title="家族关系"
          aside={
            <div className="pw-family-aside">
              <span>{detail.provenance_summary.kinship_edges} 条亲缘证据 · 确定性解析</span>
              <a
                className="pw-inline-cta"
                href={`#/family-tree?focus=${encodeURIComponent(detail.legacy_panda_id)}`}
              >
                进入全站星图并定位当前个体 <ArrowRight size={13} />
              </a>
            </div>
          }
        />
        {egoStarGraph && egoStarGraph.nodes.length > 1 ? (
          <div className="pw-family-star">
            <div className="pw-family-star-toolbar">
              <span className="pw-family-star-note">
                复用全站星图引擎 · 以「{detail.name}」为中心渲染亲缘网络，悬停查看亲缘，点击亲属直接进入其档案
              </span>
              {detail.family_graph?.has_second_hop && (
                <button
                  type="button"
                  className={showSecondHop ? 'pw-graph-toggle' : 'pw-outline-button'}
                  aria-pressed={showSecondHop}
                  onClick={() => setShowSecondHop((value) => !value)}
                >
                  {showSecondHop ? '收起祖辈（第 2 跳）' : '展开祖辈（第 2 跳）'}
                </button>
              )}
            </div>
            <FamilyStarGraph
              data={egoStarGraph}
              variant="embed"
              focusId={detail.legacy_panda_id}
              onNavigate={navigateToPanda}
            />
          </div>
        ) : (
          <div className="pw-graph-empty" role="status">
            <p>暂未解析到可靠的亲属记录。</p>
            <p className="pw-muted">证据不足时保持留白，等待审核后的资料补充。</p>
          </div>
        )}
      </section>

      {parkPandas.length > 0 && (
        <section id="sec-park" className="pw-section pw-park-section" aria-labelledby="pw-park-title">
          <div className="pw-section-heading">
            <span className="pw-section-index">06</span>
            <h2 id="pw-park-title">同园伙伴</h2>
            <div className="pw-section-aside pw-park-aside">
              <span>{parkTotal} 只</span>
              {detail.display_location && (
                <a
                  className="pw-inline-cta"
                  href={`#/?institution=${encodeURIComponent(detail.display_location)}`}
                >
                  看该园全部 <ArrowRight size={13} />
                </a>
              )}
            </div>
          </div>
          <div className="pw-park-grid">
            {parkPandas.map((panda) => <ParkCard key={panda.legacy_panda_id} panda={panda} />)}
          </div>
        </section>
      )}

      <aside className="pw-guardian-banner">
        <div className="pw-guardian-icon">
          <HeartHandshake size={22} />
        </div>
        <div className="pw-guardian-copy">
          <strong>与我们一起守护熊猫</strong>
          <p>照片与多视频投稿、留言评论与置顶均已接入本机社区库；影像经公益机构审核后对全站访客公开</p>
        </div>
        <div className="pw-guardian-actions">
          <button type="button" className="pw-outline-button" onClick={() => setContributeOpen(true)}>
            查看共建规则
          </button>
          <a className="pw-primary-button" href="#/public-good">
            公益计划 <ArrowRight size={14} />
          </a>
        </div>
      </aside>

      {commentsOpen && (
        <div
          className="pw-comment-drawer-backdrop"
          role="presentation"
          onClick={() => setCommentsOpen(false)}
        >
          <div
            className="pw-comment-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pw-comment-drawer-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="pw-comment-drawer-head">
              <div>
                <p className="pw-comment-drawer-eyebrow">评论互动 · 社区留言</p>
                <h2 id="pw-comment-drawer-title">给「{detail.name}」留言</h2>
                <p className="pw-comment-drawer-sub">
                  {comments.length} 条留言 · 已保存到本机社区库，机构审核员可置顶与隐藏
                </p>
              </div>
              <button
                type="button"
                className="pw-icon-button"
                aria-label="关闭评论互动"
                onClick={() => setCommentsOpen(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="pw-comment-drawer-body">
              <form className="pw-comment-composer" onSubmit={handleCommentSubmit}>
                <div className="pw-comment-top-row">
                  <input
                    type="text"
                    className="pw-comment-author-input"
                    value={commentAuthor}
                    onChange={(event) => setCommentAuthor(event.target.value)}
                    placeholder="昵称（选填，默认：熊猫之友）"
                    aria-label="评论昵称"
                    maxLength={24}
                  />
                  <div className="pw-comment-tags" role="group" aria-label="快捷标签">
                    {COMMENT_TAGS.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className={commentTag === tag ? 'pw-tag-chip pw-tag-chip-active' : 'pw-tag-chip'}
                        onClick={() => setCommentTag((prev) => (prev === tag ? '' : tag))}
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                </div>

                <textarea
                  className="pw-comment-textarea"
                  rows={3}
                  maxLength={300}
                  value={commentBody}
                  onChange={(event) => setCommentBody(event.target.value)}
                  placeholder={`说说你看到的「${detail.name}」近况、拍摄故事或祝福吧…`}
                  aria-label="发表评论内容"
                />

                <div className="pw-comment-footer-row">
                  <span className="pw-comment-hint">
                    留言会立即保存到本机社区库，其他访客刷新后可见 · {commentBody.length}/300
                  </span>
                  <button
                    type="submit"
                    className="pw-primary-button"
                    disabled={interactionsLoading || !commentBody.trim() || commentSubmitting}
                  >
                    <MessageSquare size={14} /> {commentSubmitting ? '正在保存…' : '发表评论'}
                  </button>
                </div>
              </form>

              {interactionError && (
                <p className="pw-upload-error" role="alert">{interactionError}</p>
              )}

              {comments.length > 0 ? (
                <ul className="pw-comment-list">
                  {comments.map((comment) => (
                    <li
                      key={comment.id}
                      className={comment.pinned ? 'pw-comment-item pw-comment-item-pinned' : 'pw-comment-item'}
                    >
                      <div className="pw-comment-avatar" aria-hidden="true">
                        {comment.author.slice(0, 1)}
                      </div>
                      <div className="pw-comment-main">
                        <div className="pw-comment-head">
                          <strong>{comment.author}</strong>
                          {comment.pinned && (
                            <span className="pw-pin-badge">
                              <Pin size={11} /> 已置顶
                            </span>
                          )}
                          {comment.tag && <span className="pw-comment-tag-pill">{comment.tag}</span>}
                          <span className="pw-comment-time">{formatCommentTime(comment.created_at)}</span>
                        </div>
                        <p className="pw-comment-body">{comment.body}</p>
                        <div className="pw-comment-actions">
                          {commentOwners[comment.id] && (
                            <button
                              type="button"
                              className={comment.pinned ? 'pw-mini-pill pw-mini-pill-active' : 'pw-mini-pill'}
                              onClick={() => void handleCommentPin(comment)}
                            >
                              <Pin size={12} /> {comment.pinned ? '取消置顶' : '置顶'}
                            </button>
                          )}
                          <button
                            type="button"
                            className={likedCommentIds.has(comment.id) ? 'pw-mini-pill pw-mini-pill-active' : 'pw-mini-pill'}
                            onClick={() => void handleCommentLike(comment.id)}
                          >
                            <ThumbsUp size={12} /> {comment.likes || 0}
                          </button>
                          {commentOwners[comment.id] && (
                            <button
                              type="button"
                              className="pw-mini-pill"
                              onClick={() => void handleCommentDelete(comment)}
                            >
                              <Trash2 size={12} /> 删除
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="pw-state pw-comment-empty">
                  <MessageSquare size={24} strokeWidth={1.4} />
                  <p>还没有评论，来写下给「{detail.name}」的第一条留言吧。</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {lightboxIndex !== null && mergedPhotos[lightboxIndex] && (
        <div
          className="pw-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${detail.name} 高清影像浏览`}
          onClick={() => setLightboxIndex(null)}
        >
          <div className="pw-lightbox-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="pw-lightbox-bar">
              <span>
                {detail.name} · 影像 {lightboxIndex + 1} / {mergedPhotos.length}
                {mergedPhotos[lightboxIndex].isLocal
                  ? `（游客投稿 · ${mediaStatusLabel(mergedPhotos[lightboxIndex].reviewStatus)}）`
                  : ''}
              </span>
              <button
                type="button"
                className="pw-lightbox-close"
                aria-label="关闭大图浏览"
                onClick={() => setLightboxIndex(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="pw-lightbox-stage">
              {mergedPhotos.length > 1 && (
                <button
                  type="button"
                  className="pw-lightbox-nav pw-lightbox-prev"
                  aria-label="上一张"
                  onClick={() => setLightboxIndex((lightboxIndex - 1 + mergedPhotos.length) % mergedPhotos.length)}
                >
                  <ChevronLeft size={22} />
                </button>
              )}
              <img
                src={mergedPhotos[lightboxIndex].resolvedUrl}
                alt={mergedPhotos[lightboxIndex].title || `${detail.name} 大图 ${lightboxIndex + 1}`}
              />
              {mergedPhotos.length > 1 && (
                <button
                  type="button"
                  className="pw-lightbox-nav pw-lightbox-next"
                  aria-label="下一张"
                  onClick={() => setLightboxIndex((lightboxIndex + 1) % mergedPhotos.length)}
                >
                  <ChevronRight size={22} />
                </button>
              )}
            </div>
            {mergedPhotos[lightboxIndex].isLocal && (
              <p className="pw-lightbox-meta-note">
                {mergedPhotos[lightboxIndex].title}
                {mergedPhotos[lightboxIndex].caption ? ` — ${mergedPhotos[lightboxIndex].caption}` : ''}
                {mergedPhotos[lightboxIndex].author ? ` · 投稿人：${mergedPhotos[lightboxIndex].author}` : ''}
              </p>
            )}
            {mergedPhotos.length > 1 && (
              <div className="pw-lightbox-thumbs">
                {mergedPhotos.map((item, idx) => (
                  <button
                    key={item.key}
                    type="button"
                    className={idx === lightboxIndex ? 'pw-lightbox-thumb active' : 'pw-lightbox-thumb'}
                    aria-label={`切换到第 ${idx + 1} 张`}
                    onClick={() => setLightboxIndex(idx)}
                  >
                    <img src={item.resolvedUrl} alt="" />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {uploadOpen && (
        <div
          className="pw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`为「${detail.name}」上传照片或视频`}
          onClick={closeUploadModal}
        >
          <div className="pw-modal-card pw-upload-modal" onClick={(event) => event.stopPropagation()}>
            <div className="pw-modal-header">
              <h3>为「{detail.name}」上传影像</h3>
              <button
                type="button"
                className="pw-icon-button"
                aria-label="关闭弹窗"
                onClick={closeUploadModal}
              >
                <X size={15} />
              </button>
            </div>

            <div className="pw-upload-mode-tabs" role="tablist" aria-label="选择上传类型">
              <button
                type="button"
                role="tab"
                aria-selected={uploadKind === 'photo'}
                className={uploadKind === 'photo' ? 'pw-upload-tab pw-upload-tab-active' : 'pw-upload-tab'}
                onClick={() => {
                  if (uploadPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(uploadPreviewUrl);
                  setUploadKind('photo');
                  setUploadFile(null);
                  setUploadPreviewUrl('');
                  setUploadError('');
                }}
              >
                <Camera size={14} /> 上传照片
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={uploadKind === 'video'}
                className={uploadKind === 'video' ? 'pw-upload-tab pw-upload-tab-active' : 'pw-upload-tab'}
                onClick={() => {
                  if (uploadPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(uploadPreviewUrl);
                  setUploadKind('video');
                  setUploadFile(null);
                  setUploadPreviewUrl('');
                  setUploadError('');
                }}
              >
                <Video size={14} /> 上传视频（支持多条）
              </button>
            </div>

            <form className="pw-upload-form" onSubmit={handleUploadSubmit}>
              <label className="pw-upload-dropzone">
                <input
                  type="file"
                  accept={uploadKind === 'photo'
                    ? 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp'
                    : 'video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov'}
                  onChange={handleUploadFileChange}
                />
                {uploadPreviewUrl ? (
                  uploadKind === 'photo' ? (
                    <img src={uploadPreviewUrl} alt="待上传图片预览" className="pw-upload-preview-media" />
                  ) : (
                    <video
                      src={uploadPreviewUrl}
                      controls
                      muted
                      playsInline
                      className="pw-upload-preview-media"
                    />
                  )
                ) : (
                  <div className="pw-upload-drop-hint">
                    <Upload size={22} />
                    <strong>
                      {uploadKind === 'photo' ? '点击选择本地照片（JPG / PNG / WebP）' : '点击选择本地视频（MP4 / WebM / MOV）'}
                    </strong>
                    <span>选中后立即预览，支持同一只熊猫上传多条视频</span>
                  </div>
                )}
              </label>

              <div className="pw-upload-fields">
                <label>
                  <span>标题 / 简介标题</span>
                  <input
                    type="text"
                    value={uploadTitle}
                    onChange={(event) => setUploadTitle(event.target.value)}
                    placeholder={`例如：${detail.name} 抱着竹笋打盹`}
                    maxLength={40}
                  />
                </label>
                <label>
                  <span>影像说明（选填）</span>
                  <textarea
                    rows={2}
                    value={uploadCaption}
                    onChange={(event) => setUploadCaption(event.target.value)}
                    placeholder="写下拍摄现场的小故事或动作细节…"
                    maxLength={180}
                  />
                </label>
                <div className="pw-upload-row-two">
                  <label>
                    <span>拍摄时间 / 地点（选填）</span>
                    <input
                      type="text"
                      value={uploadShotDate}
                      onChange={(event) => setUploadShotDate(event.target.value)}
                      placeholder="如 2026-12 · 成都基地"
                      maxLength={32}
                    />
                  </label>
                  <label>
                    <span>投稿昵称（选填）</span>
                    <input
                      type="text"
                      value={uploadAuthor}
                      onChange={(event) => setUploadAuthor(event.target.value)}
                      placeholder="默认：热心游客"
                      maxLength={20}
                    />
                  </label>
                </div>
              </div>

              {uploadError && <p className="pw-upload-error" role="alert">{uploadError}</p>}

              <p className="pw-comment-hint">
                安全提示：投稿会保存到本机待审队列并标注「待机构审核」，不污染 904 官方档案；公益机构审核通过后才对所有访客公开。
              </p>

              <div className="pw-modal-footer">
                <button type="button" className="pw-outline-button" onClick={closeUploadModal}>
                  取消
                </button>
                <button
                  type="submit"
                  className="pw-primary-button"
                  disabled={interactionsLoading || !uploadFile || uploadSubmitting}
                >
                  {uploadSubmitting ? '正在上传…' : '提交机构审核'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {contributeOpen && (
        <div
          className="pw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="百科共建与资料补充说明"
          onClick={() => setContributeOpen(false)}
        >
          <div className="pw-modal-card" onClick={(event) => event.stopPropagation()}>
            <div className="pw-modal-header">
              <h3>百科共建 · 为「{detail.name}」补充资料</h3>
              <button
                type="button"
                className="pw-icon-button"
                aria-label="关闭弹窗"
                onClick={() => setContributeOpen(false)}
              >
                <X size={15} />
              </button>
            </div>
            <p className="pw-modal-body">
              本百科坚持「来源可追溯、审核后发布、不编造传闻」。照片与视频投稿会先落入本机待审队列并标注
              「待机构审核」，由机构审核员逐条确认后对所有访客公开。
            </p>
            <ul className="pw-modal-list">
              <li>影像投稿：可在「影像档案」上传多张照片与多条视频，审核通过后进入公开影像墙。</li>
              <li>事实纠错：若发现年龄、状态（在世 / 已故 / 状态待考）需更新，由审核队列复核后发布。</li>
              <li>评论互动：留言立即保存到本机社区库，支持点赞；机构审核员可置顶或隐藏不友善内容。</li>
            </ul>
            <div className="pw-modal-footer">
              <a className="pw-outline-button" href="#/public-good" onClick={() => setContributeOpen(false)}>
                阅读完整公益准则
              </a>
              <button type="button" className="pw-primary-button" onClick={() => setContributeOpen(false)}>
                我知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const PublicFamilyTreePage: React.FC = () => (
  <div className="pw-family-page" style={{ paddingTop: '88px' }}>
    <header style={{ maxWidth: '860px' }}>
      <p className="pw-eyebrow">探索熊猫 · 全站家族关系星图</p>
      <h1 className="pw-page-title">全站大熊猫家族关系星图</h1>
      <p className="pw-page-sub">
        基于 904 条底库档案与 901 条确定性亲缘关系构建 · 零 LLM、零编造 · 拖动节点即可重塑星座，
        点击任意节点直达个体百科档案。
      </p>
    </header>
    <div style={{ marginTop: '26px' }}>
      <GlobalFamilyGraphCanvas />
    </div>
  </div>
);
