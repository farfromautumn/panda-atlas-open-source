import {
  DraftImportFieldOption,
  DraftImportRow,
  ExperienceRecord,
  HistoryBatchRecord,
  ImportDraftPreview,
  SimulatedVerificationTask,
  TrustedSourceDraft,
} from '../types/verification';

/**
 * Fictional mock workflow seed data + shared CSV/JSON draft parser.
 * All domains use `.invalid`; all tasks/retries are local UI simulations (NOT real Agent runs).
 */

export const INITIAL_TRUSTED_SOURCES: TrustedSourceDraft[] = [
  {
    id: 'src-archive-a',
    sourceKey: 'archive_a',
    name: '繁育基地 A 公开档案',
    channelOrDomain: 'archive-a.example.invalid',
    category: '机构公开档案',
    accessScope: '公开个体基础档案与迁出记录摘录',
    dateRuleDraft: '记录标注发布日期（草案）',
    priority: 1,
    enabled: true,
    authStatus: 'demo_whitelist',
    notes: '当前仅作前端界面演示来源；正式范围与引用口径待机构访谈确认。',
    isDraftDemo: true,
    trustScore: 0.92,
  },
  {
    id: 'src-records-b',
    sourceKey: 'records_b',
    name: '保护中心 B 个体记录',
    channelOrDomain: 'records-b.example.invalid',
    category: '机构公开记录',
    accessScope: '公开迁移公告、体检与生活区安置简讯',
    dateRuleDraft: '记录标注发布日期（草案）',
    priority: 2,
    enabled: true,
    authStatus: 'demo_whitelist',
    notes: '当与基地 A 发布时间差异较大时，冲突事实并列交由人工裁决。',
    isDraftDemo: true,
    trustScore: 0.88,
  },
  {
    id: 'src-bulletin-c',
    sourceKey: 'bulletin_c',
    name: '园区动态简报 C',
    channelOrDomain: 'bulletin-c.example.invalid',
    category: '园区新闻简报',
    accessScope: '公开科普展区动向与季节体测说明',
    dateRuleDraft: '公告发文日期（草案）',
    priority: 3,
    enabled: true,
    authStatus: 'pending_interview',
    notes: '用于演示辅助佐证；正式是否纳入一级来源待确认。',
    isDraftDemo: true,
    trustScore: 0.74,
  },
  {
    id: 'src-annual-d',
    sourceKey: 'annual_d',
    name: '保护区年报摘要 D',
    channelOrDomain: 'annual-d.example.invalid',
    category: '年度公开报告',
    accessScope: '年度公开汇总文本（部分条目缺少具体月日）',
    dateRuleDraft: '年份归档口径（草案）',
    priority: 4,
    enabled: false,
    authStatus: 'pending_interview',
    notes: '历史展板类材料可能缺少精确发布日期，需在界面提示日期缺失。',
    isDraftDemo: true,
    trustScore: 0.61,
  },
  {
    id: 'src-pedigree-restricted',
    sourceKey: 'restricted_pedigree',
    name: '未授权谱系库示例（禁止接入）',
    channelOrDomain: 'restricted-pedigree.example.invalid',
    category: '受限数据库示例',
    accessScope: '禁止访问 · 本期明确排除范围',
    dateRuleDraft: '不可用',
    priority: 5,
    enabled: false,
    authStatus: 'paused',
    notes: '依据项目范围约束禁止访问未授权谱系数据库，默认保持停用状态。',
    isDraftDemo: true,
    trustScore: null,
  },
];

export const INITIAL_SIMULATED_TASKS: SimulatedVerificationTask[] = [
  {
    id: 'task-b01',
    batchCode: 'B-01',
    title: '模拟批次 B-01 · 演示核验任务',
    entityTypeLabel: '大熊猫个体（虚构）',
    sourceFileName: 'demo_batch_b01_sample.csv',
    selectedFields: ['性别', '出生日期', '现居地', '母亲'],
    enabledSources: ['繁育基地 A 公开档案', '保护中心 B 个体记录', '园区动态简报 C'],
    totalEntries: 12,
    processedEntries: 12,
    failedEntries: 0,
    status: 'completed',
    createdAt: '2026-12-04 09:00',
    updatedAt: '2026-12-04 10:35',
    failureItems: [],
    retrievalMode: 'fixed_sources',
    isSimulated: true,
  },
  {
    id: 'task-b00-int',
    jobId: 'job-b00-int',
    batchCode: 'B-00-INT',
    title: '模拟批次 B-00-INT · 中断恢复演示任务',
    entityTypeLabel: '大熊猫个体（虚构）',
    sourceFileName: 'demo_batch_b00_interrupted.csv',
    selectedFields: ['性别', '出生日期', '现居地'],
    enabledSources: ['繁育基地 A 公开档案', '保护中心 B 个体记录'],
    totalEntries: 10,
    processedEntries: 6,
    failedEntries: 0,
    status: 'interrupted',
    createdAt: '2026-12-03 18:10',
    updatedAt: '2026-12-03 18:22',
    failureItems: [],
    sourceErrors: {
      records_b: '服务重启中断：已完成前 6/10 条并保留断点检查点（模拟演示）',
    },
    retrievalMode: 'fixed_sources',
    isSimulated: true,
  },
  {
    id: 'task-b00-partial',
    batchCode: 'B-00',
    title: '模拟批次 B-00 · 含失败项演示任务',
    entityTypeLabel: '大熊猫个体（虚构）',
    sourceFileName: 'demo_batch_b00_sample.csv',
    selectedFields: ['性别', '出生日期', '现居地'],
    enabledSources: ['繁育基地 A 公开档案', '保护中心 B 个体记录'],
    totalEntries: 10,
    processedEntries: 10,
    failedEntries: 2,
    status: 'partial_failed',
    createdAt: '2026-12-03 16:10',
    updatedAt: '2026-12-03 16:28',
    failureItems: [
      {
        id: 'fail-b00-01',
        entryCode: 'DEMO-008',
        entryName: '林溪（演示）',
        reason: '模拟来源响应超时（演示）',
        suggestion: '点击「重试失败条目」模拟单条重跑，或检查可信来源超时阈值配置。',
        retryable: true,
        retried: false,
      },
      {
        id: 'fail-b00-02',
        entryCode: 'DEMO-010',
        entryName: '宁宁（演示）',
        reason: '原文缺少可解析日期（演示）',
        suggestion: '可保留缺失记录并在审核工作台手工核对，或点击重试验证模拟恢复。',
        retryable: true,
        retried: false,
      },
    ],
    retrievalMode: 'fixed_sources',
    isSimulated: true,
  },
];

export const INITIAL_EXPERIENCES: ExperienceRecord[] = [
  {
    id: 'exp-demo-01',
    version: 1,
    status: 'confirmed',
    runId: 'mock-run-lanxi-2',
    fieldKey: 'birth_date',
    reviewId: 'mock-rev-exp-1',
    evidenceIds: ['ev-lanxi-birth-a1', 'ev-lanxi-birth-b'],
    errorType: 'date_semantics',
    scenario: '转入登记表晚于原基地出生建档约一个月且相差数日',
    correction: '优先核对原出生档案与转入日期口径差异，不直接覆盖原出生日期',
    rule: '当不同机构出现相差 30 天内的出生日期记载时，标记多版本冲突并交人工核对登记口径。',
    keywords: ['出生日期', '转入登记表', '满月补登'],
    proposedBy: 'human',
    createdAt: '2026-12-03 14:20',
    decision: {
      outcome: 'confirmed',
      reviewer: '志愿者 A',
      rationale: '已通过双人复核确认适用规则草案。',
    },
  },
  {
    id: 'exp-demo-02',
    version: 1,
    status: 'pending',
    runId: 'mock-run-zhuzhu-2',
    fieldKey: 'habitat',
    reviewId: 'mock-rev-exp-2',
    evidenceIds: ['ev-zhuzhu-habitat-b'],
    errorType: 'historic_migration',
    scenario: '园区借调巡展简报与常驻保护基地档案并存',
    correction: '需区分临时巡展与永久迁入再更新常驻现居地',
    rule: '检索到短期巡展报道时保留原基地作为备选对比事实，不直接替换常驻地。',
    keywords: ['巡展', '借调', '常驻地'],
    proposedBy: 'model',
    createdAt: '2026-12-04 10:15',
    decision: null,
  },
];

export const HISTORICAL_ARCHIVED_BATCHES: HistoryBatchRecord[] = [
  {
    batchCode: 'B-00',
    title: '模拟批次 B-00 · 含失败项演示任务',
    entityTypeLabel: '大熊猫个体（虚构）',
    createdAt: '2026-12-03 16:10',
    lastVerifiedAt: '2026-12-03 16:28',
    reviewer: '志愿者 B',
    totalEntries: 10,
    confirmedCount: 8,
    conflictCount: 1,
    updateCount: 2,
    insufficientCount: 2,
    deferredCount: 1,
    status: 'partial_failed',
    entryIds: [],
    datasetScope: 'public_demo',
    isSimulated: true,
  },
];

export const DEMO_IMPORT_PRESETS: {
  standardCsv: { fileName: string; format: 'csv'; rawText: string };
  abnormalCsv: { fileName: string; format: 'csv'; rawText: string };
} = {
  standardCsv: {
    fileName: 'demo_12_entries_standard.csv',
    format: 'csv',
    rawText: [
      '条目编号,条目名称,性别,出生日期,现居地,母亲,体重记录,体貌与识别特征',
      'MOCK-101,竹韵（虚构）,雌性,2018-07-11,繁育基地 A,华华（虚构）,106 kg,左耳微折，肩带较宽',
      'MOCK-102,雪团（虚构）,雄性,2019-09-02,保护中心 B,兰兰（虚构）,114 kg,鼻梁略白，性格活跃',
      'MOCK-103,松果（虚构）,雄性,2020-08-19,繁育基地 A,梅梅（虚构）,98 kg,眼圈偏圆，爱爬栖架',
      'MOCK-104,青露（虚构）,雌性,2017-06-24,生态科普馆 D,未记录,110 kg,右前肢内侧有浅色斑',
      'MOCK-105,谷雨（虚构）,雌性,2021-04-20,野化培训站 C,兰兰（虚构）,89 kg,幼年期体型偏紧凑',
      'MOCK-106,云杉（虚构）,雄性,2016-10-12,保护中心 B,华华（虚构）,121 kg,吻部较长，背毛浓密',
      'MOCK-107,霜叶（虚构）,雌性,2018-10-08,繁育基地 A,未记录,102 kg,耳廓偏圆，习惯仰卧进食',
      'MOCK-108,星河（虚构）,雄性,2019-07-30,保护中心 B,梅梅（虚构）,116 kg,肩部黑带呈弧形过渡',
      'MOCK-109,清溪（虚构）,雌性,2020-06-15,生态科普馆 D,华华（虚构）,95 kg,鼻端粉斑明显',
      'MOCK-110,月桂（虚构）,雌性,2017-09-21,繁育基地 A,未记录,109 kg,尾尖微白，行动沉稳',
      'MOCK-111,南风（虚构）,雄性,2021-08-03,野化培训站 C,兰兰（虚构）,92 kg,眼斑斜向上延伸',
      'MOCK-112,知秋（虚构）,雌性,2018-09-14,保护中心 B,梅梅（虚构）,107 kg,双耳间距偏宽',
    ].join('\n'),
  },
  abnormalCsv: {
    fileName: 'demo_11_entries_with_issues.csv',
    format: 'csv',
    rawText: [
      '条目编号,条目名称,性别,出生日期,现居地,母亲',
      'ERR-201,禾苗（虚构）,雌性,2019-08-11,繁育基地 A,华华（虚构）',
      ',缺编号演示条目,雄性,2020-07-09,保护中心 B,未记录',
      'ERR-203,,雌性,2018-09-22,繁育基地 A,兰兰（虚构）',
      'ERR-204,秋实（虚构）,雄性,2020/99/99,保护中心 B,梅梅（虚构）',
      'ERR-205,初雪（虚构）,雌性,2021-07-18,生态科普馆 D,未记录',
      'ERR-206,白露（虚构）,雌性,2017-09-07,繁育基地 A,华华（虚构）',
      'ERR-207,谷风（虚构）,雄性,2019-10-01,保护中心 B,兰兰（虚构）',
      'ERR-208,晴川（虚构）,雌性,2018-06-29,繁育基地 A,未记录',
      'ERR-209,山岚（虚构）,雄性,2020-08-14,野化培训站 C,梅梅（虚构）',
      'ERR-210,青禾（虚构）,雌性,2019-09-17,保护中心 B,华华（虚构）',
      'ERR-211,微光（虚构）,雄性,2021-06-05,生态科普馆 D,未记录',
    ].join('\n'),
  },
};

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function isValidCalendarDate(raw: string): boolean {
  const match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(year, month - 1, day);
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day;
}

function pickColumnName(headers: string[], candidates: string[]): string | null {
  for (const cand of candidates) {
    const found = headers.find((h) => h.trim().toLowerCase() === cand.toLowerCase());
    if (found) return found;
  }
  return null;
}

export function parseCsvOrJsonDraft(input: {
  fileName: string;
  format: 'csv' | 'json';
  rawText: string;
}): ImportDraftPreview {
  const { fileName, format, rawText } = input;
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  const warnings: string[] = [];
  const blockingErrors: string[] = [];

  if (!cleaned) {
    return {
      fileName,
      format,
      rows: [],
      fields: [],
      warnings: [],
      blockingErrors: ['上传内容为空，请重新选择 CSV 或 JSON 结构化文件。'],
      validRowCount: 0,
    };
  }

  let headers: string[] = [];
  let rawRecords: Array<Record<string, string>> = [];

  if (format === 'json') {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { entries?: unknown }).entries)
          ? (parsed as { entries: unknown[] }).entries
          : null;

      if (!list || list.length === 0) {
        blockingErrors.push('JSON 文件需包含非空对象数组（或 { "entries": [...] }）。');
      } else {
        const keySet = new Set<string>();
        for (const item of list) {
          if (typeof item === 'object' && item !== null) {
            for (const k of Object.keys(item)) {
              keySet.add(k);
            }
          }
        }
        headers = Array.from(keySet);
        rawRecords = list.map((item) => {
          const rec: Record<string, string> = {};
          if (typeof item === 'object' && item !== null) {
            for (const h of headers) {
              const val = (item as Record<string, unknown>)[h];
              rec[h] = val === undefined || val === null ? '' : String(val).trim();
            }
          }
          return rec;
        });
      }
    } catch {
      blockingErrors.push('JSON 语法解析失败，请检查文件格式是否为标准 UTF-8 JSON。');
    }
  } else {
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) {
      blockingErrors.push('CSV 至少需要包含 1 行表头和 1 行条目数据。');
    } else {
      headers = splitCsvLine(lines[0]).filter((h) => h.length > 0);
      rawRecords = lines.slice(1).map((line) => {
        const cells = splitCsvLine(line);
        const rec: Record<string, string> = {};
        headers.forEach((h, idx) => {
          rec[h] = (cells[idx] ?? '').trim();
        });
        return rec;
      });
    }
  }

  if (blockingErrors.length > 0) {
    return {
      fileName,
      format,
      rows: [],
      fields: [],
      warnings,
      blockingErrors,
      validRowCount: 0,
    };
  }

  const idCol = pickColumnName(headers, ['条目编号', '编号', 'code', 'id', 'entry_code', '谱系号']);
  const nameCol = pickColumnName(headers, ['条目名称', '名称', 'name', 'title', 'entry_name', '主体']);

  if (!idCol && !nameCol) {
    blockingErrors.push('未识别到条目编号或名称列（建议表头含「条目编号」「条目名称」「主体」或 code/name）。');
  }

  const fieldHeaders = headers.filter((h) => h !== idCol && h !== nameCol);
  if (fieldHeaders.length === 0) {
    blockingErrors.push('除条目名称/编号外，未识别到可比对的业务字段列。');
  }

  const fields: DraftImportFieldOption[] = fieldHeaders.map((key) => {
    const nonEmptyValues = rawRecords.map((r) => r[key] ?? '').filter((v) => v.length > 0);
    return {
      key,
      label: key,
      sampleValue: nonEmptyValues[0] ?? '—',
      nonEmptyCount: nonEmptyValues.length,
      selected: true,
    };
  });

  const rows: DraftImportRow[] = rawRecords.map((rec, idx) => {
    const entryCode = idCol ? (rec[idCol] ?? '') : '';
    const entryName = nameCol ? (rec[nameCol] ?? '') : '';
    const issues: string[] = [];

    if (idCol && !entryCode) {
      issues.push('缺少条目编号');
    }
    if (nameCol && !entryName) {
      issues.push('缺少条目名称');
    }

    for (const key of fieldHeaders) {
      const val = rec[key] ?? '';
      if (
        val &&
        val !== '未记录' &&
        val !== '待补充' &&
        (key.includes('日期') || key.toLowerCase().includes('date') || key.includes('截至')) &&
        !isValidCalendarDate(val)
      ) {
        issues.push(`${key}格式异常（${val}）`);
      }
    }

    const values: Record<string, string> = {};
    for (const key of fieldHeaders) {
      values[key] = rec[key] ?? '';
    }

    return {
      rowNumber: idx + 1,
      entryCode,
      entryName,
      values,
      issues,
    };
  });

  const validRowCount = rows.filter((r) => r.issues.length === 0).length;
  const issueRowCount = rows.length - validRowCount;

  if (rows.length < 10 || rows.length > 20) {
    warnings.push(`当前样本共 ${rows.length} 条；本期边界建议每次处理 10–20 条样本，可继续预览核对。`);
  }
  if (issueRowCount > 0) {
    warnings.push(`检测到 ${issueRowCount} 行存在缺漏或日期格式问题；启动模拟任务时将记为失败项以便定位处理。`);
  }
  if (validRowCount === 0 && blockingErrors.length === 0) {
    blockingErrors.push('所有导入行均存在必填校验错误，请修复后重试。');
  }

  return {
    fileName,
    format,
    rows,
    fields,
    warnings,
    blockingErrors,
    validRowCount,
  };
}
