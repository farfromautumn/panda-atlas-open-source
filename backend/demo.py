from .domain import TrustedSource
from .search import SearchHit
from .workbooks import Sheet, WorkbookImport, adapt_workbook


DEMO_TITLE = "熊猫村公开模拟样例"
DEMO_SCOPE = {"is_mock_sample": True, "dataset_scope": "public_demo"}
DEMO_SOURCE = TrustedSource(domain="panda-fixtures.example", name="模拟档案 A", trust_tier="supporting", authorized=True, **DEMO_SCOPE)
DEMO_OPPOSING = TrustedSource(domain="panda-opposing.example", name="模拟档案 B", trust_tier="supporting", authorized=True, **DEMO_SCOPE)
DEMO_SOURCES = [DEMO_SOURCE, DEMO_OPPOSING]

DEMO_ROWS = (
    ("ding-base", "丁丁样例", "900101", "Ding Ding", "基础信息", "丁丁样例为雌性；2010年2月1日出生",
     "丁丁样例谱系号900101。丁丁样例为雌性。丁丁样例2010年2月1日出生。", None),
    ("ding-kin", "丁丁样例", "900101", "Ding Ding", "亲属关系", "丁丁样例的母亲为青竹样例",
     "丁丁样例谱系号900101。丁丁样例的母亲为青竹样例。", None),
    ("qi-move", "七仔样例", "900102", "Qi Zai", "现居地与流转", "七仔样例2011年迁至甲馆；现居甲馆",
     "七仔样例谱系号900102。七仔样例2011年迁至甲馆。七仔样例2018年迁至乙馆。七仔样例目前生活在乙馆。", None),
    ("he-sex", "和叶样例", "900103", "He Ye", "基础信息", "和叶样例原记雄性",
     "和叶样例谱系号900103。和叶样例2024年1月鉴定为雌性。", None),
    ("registry", "顿顿样例", "9001336", "Dun Dun", "出生与谱系", "谱系号9001336对应主体顿顿样例",
     "谱系号9001336对应主体顿顿样例。", "谱系号9001336对应主体兰韵样例。"),
    ("ping-a", "Ping Ping", "900104", "平平样例", "出生与谱系", "Ping Ping 2012年出生",
     "Ping Ping 谱系号900104。Ping Ping 2012年出生。", "Ping Ping 谱系号900105。Ping Ping 2019年出生。"),
    ("ping-b", "Ping Ping", "900105", "萍萍样例", "出生与谱系", "Ping Ping 2019年出生",
     "Ping Ping 谱系号900105。Ping Ping 2019年出生。", None),
    ("du-a", "Du Du", "900106", "都都样例", "出生与谱系", "Du Du 2013年出生",
     "Du Du 谱系号900106。Du Du 2013年出生。", None),
    ("du-b", "Du Du", "900107", "嘟嘟样例", "出生与谱系", "Du Du 2020年出生",
     "Du Du 谱系号900107。Du Du 2020年出生。", None),
    ("suspect", "昂坪样例", "900108", "Ang Ping", "基础信息", "昂坪样例名称疑似误录为梦兆样例",
     "模拟档案仅登记名称存在疑点，个体及谱系号待进一步核实。", None),
)
MOCK_PAGES = {
    f"https://{source.domain}/{key}": text
    for key, _, _, _, _, _, first, second in DEMO_ROWS
    for source, text in zip(DEMO_SOURCES, (first, second), strict=True) if text
}


def demo_domain():
    columns = ["序号", "层级", "主体", "类别", "陈述", "状态", "状态理由", "数据来源", "截至", "谱系号", "别名"]
    rows = []
    for index, (key, name, book, aliases, category, statement, _, _) in enumerate(DEMO_ROWS, 1):
        urls = [url for url in MOCK_PAGES if url.endswith(f"/{key}")]
        raw = dict(zip(columns, (
            index, "模拟样例", name, category, statement, "待核验", "演示构造数据",
            " ".join(urls), "2026-10", book, aliases,
        ), strict=True))
        raw.update(DEMO_SCOPE)
        rows.append({"source_row_index": index + 1, "raw_row": raw})
    return adapt_workbook(
        [Sheet("公开模拟台账", 1, columns, rows)], WorkbookImport(title=DEMO_TITLE, **DEMO_SCOPE),
    )


def demo_hits(ledger_source: str | None) -> list[SearchHit]:
    return [
        SearchHit(url=url, snippet="脚本构造的搜索摘要。", published_on="2026-10-01")
        for url in MOCK_PAGES if ledger_source and url in ledger_source
    ]
