"""Deterministic institution directory for the public panda encyclopedia.

Maps verified panda research bases, zoos and conservation centres to official
institution or public-agency pages, and resolves the country / region a recorded place belongs
to. Matching is intentionally textual and conservative: only explicit markers
listed below are recognised, and an unknown place yields ``None`` rather than a
guessed or search-engine link.
"""

from __future__ import annotations

from urllib.parse import urlsplit

CHENGDU_BASE_URL = "https://www.panda.org.cn/"
PANDA_CENTER_URL = "https://www.forestry.gov.cn/c/dxm/"
BEIJING_ZOO_URL = "https://www.bjzoo.com/"

# Within a place string, prefer the longest explicit marker.
OFFICIAL_URL_RULES: tuple[tuple[tuple[str, ...], str], ...] = (
    # --- China mainland research bases ---
    (("中国大熊猫保护研究中心", "卧龙神树坪", "卧龙核桃坪", "神树坪", "核桃坪",
      "碧峰峡基地", "都江堰基地", "雅安基地", "卧龙"), PANDA_CENTER_URL),
    (("成都大熊猫繁育研究基地", "成都大熊猫繁育基地", "成都基地", "熊猫谷"),
     CHENGDU_BASE_URL),
    # --- China mainland zoos ---
    (("北京动物园",), BEIJING_ZOO_URL),
    (("重庆动物园", "重慶動物園"), "https://cgj.cq.gov.cn/cgyw/zqgy/sssdgyjs/elgy/202506/t20250617_14719846.html"),
    (("成都动物园",), "https://www.cdzoo.com.cn/"),
    (("长隆野生动物世界", "長隆野生動物世界", "长隆", "長隆"), "https://www.chimelong.com/gz/safaripark/"),
    (("上海野生动物园",), "https://english.pudong.gov.cn/chinashftz/2026-05/29/c_1187379.htm"),
    (("红山森林动物园", "红山动物园", "南京红山"), "https://www.njhszoo.com/"),
    (("陕西秦岭大熊猫研究基地", "秦岭大熊猫研究中心", "秦岭四宝科学公园", "秦岭四宝"),
     "https://www.sxggwhy.com/venue/detail?id=690af250615fee25154290c0"),
    (("大连森林动物园", "大连动物园"), "https://www.dlzoo.com/"),
    (("深圳野生动物园",), "https://www.szzoo.net/"),
    (("杭州野生动物世界",), "https://www.hzsp.com/"),
    # --- China Hong Kong / Macau / Taiwan ---
    (("澳门石排湾", "石排湾郊野公园", "澳门大熊猫馆", "澳門大熊貓館"),
     "https://www.iam.gov.mo/nature/c/panda"),
    (("台北市立动物园", "台北市動物園", "台北动物园"), "https://www.zoo.gov.taipei/"),
    (("香港海洋公园", "香港海洋公園"), "https://www.oceanpark.com.hk/"),
    # --- Overseas partner zoos ---
    (("爱宝乐园", "愛寶樂園", "三星爱宝"), "https://www.everland.com/"),
    (("上野动物园", "上野動物園", "东京上野", "東京上野"), "https://www.tokyo-zoo.net/zoo/ueno/"),
    (("冒险大世界", "冒險大世界"), "https://www.aws-s.com/"),
    (("天堂动物园", "天堂動物園", "Pairi Daiza"), "https://www.pairidaiza.eu/"),
    (("博瓦勒",), "https://www.zoobeauval.com/"),
    (("美泉宫动物园", "美泉宮動物園", "美泉宫"), "https://www.zoovienna.at/"),
    (("欧维汉动物园", "歐維漢動物園", "欧维汉", "歐維漢"), "https://www.ouwehand.nl/"),
    (("莫斯科动物园", "莫斯科動物園"), "https://moscowzoo.ru/"),
    (("马来西亚国家动物园", "馬來西亞國家動物園", "Zoo Negara"),
     "https://www.zoonegara.my/"),
    (("河川生态园", "河川生態園"), "https://www.mandai.com/en/river-wonders.html"),
    (("卡塔尔豪尔", "卡塔爾豪爾", "豪尔熊猫馆", "豪爾熊貓館", "Al Khor"),
     "https://visitqatar.com/cn-zh/things-to-do/family-break/parks/panda-park"),
    (("华盛顿国家动物园", "華盛頓國家動物園", "史密森尼国家动物园", "史密森尼國家動物園",
      "Smithsonian National Zoo", "Smithsonian’s National Zoo", "Smithsonian's National Zoo"),
     "https://nationalzoo.si.edu/"),
    (("圣地亚哥动物园", "聖地亞哥動物園"), "https://zoo.sandiegozoo.org/"),
    (("亚特兰大动物园", "亞特蘭大動物園"), "https://zooatlanta.org/"),
    (("孟菲斯动物园", "孟菲斯動物園"), "https://www.memphiszoo.org/"),
    (("柏林动物园", "柏林動物園"), "https://www.zoo-berlin.de/"),
    (("哥本哈根动物园", "哥本哈根動物園"), "https://www.zoo.dk/"),
    (("艾赫泰里",), "https://mesizoo.fi/"),
    (("马德里动物园", "馬德里動物園"), "https://www.zoomadrid.com/"),
    (("爱丁堡动物园", "愛丁堡動物園"), "https://www.edinburghzoo.org.uk/"),
    (("清迈动物园", "清邁動物園"), "https://www.tourismthailand.org/attraction/chiang-mai-zoo"),
    (("阿德莱德动物园", "阿德萊德動物園"),
     "https://www.zoossa.com.au/adelaide-zoo/"),
    (("查普尔特佩克", "查普爾特佩克"), "https://data.sedema.cdmx.gob.mx/zoo_chapultepec/index.php/aprende/2-informacion-para-visitantes"),
)

# Match specific country and region markers before the mainland fallback.
OVERSEAS_COUNTRIES: tuple[tuple[tuple[str, ...], str], ...] = (
    (("日本", "上野动物园", "上野動物園", "东京上野", "東京上野", "冒险大世界", "冒險大世界", "神户王子", "神戶王子", "白浜"), "日本"),
    (("韩国", "韓國", "爱宝乐园", "愛寶樂園", "三星爱宝"), "韩国"),
    (("美国", "美國", "华盛顿国家动物园", "華盛頓國家動物園", "圣地亚哥", "聖地亞哥",
      "亚特兰大", "亞特蘭大", "孟菲斯", "史密森尼", "Smithsonian"), "美国"),
    (("法国", "法國", "博瓦勒", "圣艾尼昂", "聖艾尼昂"), "法国"),
    (("德国", "德國", "柏林动物园", "柏林動物園", "慕尼黑"), "德国"),
    (("比利时", "比利時", "天堂动物园", "天堂動物園", "Pairi Daiza"), "比利时"),
    (("奥地利", "奧地利", "美泉宫", "美泉宮", "维也纳", "維也納"), "奥地利"),
    (("荷兰", "荷蘭", "欧维汉", "歐維漢", "雷嫩"), "荷兰"),
    (("丹麦", "丹麥", "哥本哈根动物园", "哥本哈根動物園"), "丹麦"),
    (("芬兰", "芬蘭", "艾赫泰里"), "芬兰"),
    (("西班牙", "马德里动物园", "馬德里動物園"), "西班牙"),
    (("英国", "英國", "爱丁堡动物园", "愛丁堡動物園"), "英国"),
    (("俄罗斯", "俄羅斯", "莫斯科"), "俄罗斯"),
    (("新加坡", "河川生态园", "河川生態園"), "新加坡"),
    (("马来西亚", "馬來西亞", "Zoo Negara"), "马来西亚"),
    (("泰国", "泰國", "清迈动物园", "清邁動物園"), "泰国"),
    (("卡塔尔", "卡塔爾", "豪尔", "豪爾", "Al Khor"), "卡塔尔"),
    (("澳大利亚", "澳大利亞", "澳洲", "阿德莱德动物园", "阿德萊德動物園"), "澳大利亚"),
    (("墨西哥", "查普尔特佩克", "查普爾特佩克"), "墨西哥"),
)

GREATER_CHINA_COUNTRIES: tuple[tuple[tuple[str, ...], str], ...] = (
    (("香港", "澳门", "澳門", "台湾", "台灣", "台北", "臺北", "高雄", "台中", "台南", "新竹",
      "桃园", "桃園", "石排湾郊野公园", "石排灣郊野公園"), "中国港澳台"),
)

# Province / municipality markers for deterministic geographic grouping. Longest
# marker wins, so a specific county or base name is not shadowed by a shorter
# city name. Only places explicitly listed here are recognised.
PROVINCE_MARKERS: tuple[tuple[tuple[str, ...], str], ...] = (
    (("北京市", "北京"), "北京市"),
    (("天津市", "天津"), "天津市"),
    (("上海市", "上海"), "上海市"),
    (("重庆市", "重慶市", "重庆", "重慶"), "重庆市"),
    (("河北省", "河北", "石家庄", "石家莊"), "河北省"),
    (("山西省", "山西", "太原"), "山西省"),
    (("辽宁省", "遼寧省", "辽宁", "遼寧", "沈阳", "瀋陽", "大连", "大連"), "辽宁省"),
    (("吉林省", "吉林", "长春", "長春"), "吉林省"),
    (("黑龙江省", "黑龍江省", "黑龙江", "黑龍江", "哈尔滨", "哈爾濱"), "黑龙江省"),
    (("江苏省", "江蘇省", "江苏", "江蘇", "南京", "苏州", "蘇州", "无锡", "無錫", "常州"),
     "江苏省"),
    (("浙江省", "浙江", "杭州", "宁波", "寧波", "温州", "溫州", "绍兴", "紹興", "金华", "金華"),
     "浙江省"),
    (("安徽省", "安徽", "合肥"), "安徽省"),
    (("福建省", "福建", "福州", "厦门", "廈門"), "福建省"),
    (("江西省", "江西", "南昌"), "江西省"),
    (("山东省", "山東省", "山东", "山東", "济南", "濟南", "青岛", "青島"), "山东省"),
    (("河南省", "河南", "郑州", "鄭州"), "河南省"),
    (("湖北省", "湖北", "武汉", "武漢"), "湖北省"),
    (("湖南省", "湖南", "长沙", "長沙"), "湖南省"),
    (("广东省", "廣東省", "广东", "廣東", "广州", "廣州", "深圳", "长隆", "長隆",
      "东莞", "東莞"), "广东省"),
    (("广西壮族自治区", "廣西壯族自治區", "广西", "廣西", "南宁", "南寧", "桂林"), "广西壮族自治区"),
    (("海南省", "海南", "海口", "三亚", "三亞"), "海南省"),
    (("四川省", "四川", "成都", "都江堰", "卧龙", "臥龍", "神树坪", "雅安", "碧峰峡",
      "绵阳", "绵陽", "广元", "廣元", "汉中", "漢中", "宝兴", "寶興", "汶川", "平武",
      "芦山", "蘆山", "石棉", "美姑", "青川", "北川", "九寨沟", "九寨溝", "阿坝",
      "阿壩", "甘孜", "凉山", "涼山"), "四川省"),
    (("贵州省", "貴州省", "贵州", "貴州", "贵阳", "貴陽", "遵义", "遵義"), "贵州省"),
    (("云南省", "雲南省", "云南", "雲南", "昆明", "丽江", "麗江", "大理", "曲靖"), "云南省"),
    (("西藏自治区", "西藏", "拉萨", "拉薩"), "西藏自治区"),
    (("陕西省", "陝西省", "陕西", "陝西", "西安", "秦岭", "秦嶺", "楼观台", "樓觀台",
      "佛坪", "太白", "宝鸡", "寶雞"), "陕西省"),
    (("甘肃省", "甘肅省", "甘肃", "甘肅", "兰州", "蘭州", "天水", "陇南", "隴南"), "甘肃省"),
    (("青海省", "青海", "西宁", "西寧"), "青海省"),
    (("宁夏回族自治区", "寧夏回族自治區", "宁夏", "寧夏", "银川", "銀川"), "宁夏回族自治区"),
    (("新疆维吾尔自治区", "新疆維吾爾自治區", "新疆", "乌鲁木齐", "烏魯木齊"), "新疆维吾尔自治区"),
    (("内蒙古自治区", "內蒙古自治區", "内蒙古", "內蒙古", "呼和浩特"), "内蒙古自治区"),
)

MAINLAND_MARKERS: tuple[str, ...] = (
    "中国", "中國", "北京", "天津", "上海", "重庆", "重慶", "河北", "山西", "辽宁", "遼寧",
    "吉林", "黑龙江", "黑龍江", "江苏", "江蘇", "浙江", "安徽", "福建", "江西", "山东", "山東",
    "河南", "湖北", "湖南", "广东", "廣東", "广西", "廣西", "海南", "四川", "贵州", "貴州",
    "云南", "雲南", "西藏", "陕西", "陝西", "甘肃", "甘肅", "青海", "宁夏", "寧夏", "新疆",
    "内蒙古", "內蒙古", "成都", "都江堰", "卧龙", "臥龍", "神树坪", "雅安", "碧峰峡", "绵阳",
    "廣元", "广元", "汉中", "漢中", "秦岭", "秦嶺", "楼观台", "樓觀台", "佛坪", "南京", "杭州", "熊猫谷", "核桃坪",
    "广州", "廣州", "深圳", "大连", "大連", "长隆", "長隆", "昆明", "贵阳", "貴陽", "长沙",
    "長沙", "武汉", "武漢", "济南", "濟南", "青岛", "青島", "郑州", "鄭州", "福州", "厦门",
    "廈門", "苏州", "蘇州", "无锡", "無錫", "常州", "温州", "溫州", "宁波", "寧波", "绍兴",
    "紹興", "金华", "金華", "合肥", "南昌", "南宁", "南寧", "桂林", "海口", "三亚", "三亞",
    "石家庄", "石家莊", "太原", "兰州", "蘭州", "西宁", "西寧", "银川", "銀川", "乌鲁木齐",
    "烏魯木齊", "呼和浩特", "长春", "長春", "哈尔滨", "哈爾濱", "沈阳", "瀋陽", "拉萨", "拉薩",
    "丽江", "麗江", "大理", "曲靖", "遵义", "遵義", "宝鸡", "寶雞", "天水", "陇南", "隴南",
    "阿坝", "阿壩", "甘孜", "凉山", "涼山",
)


def _clean_texts(texts):
    cleaned = []
    for value in texts:
        if isinstance(value, str):
            text = value.strip()
            if text:
                cleaned.append(text)
    return cleaned


def _most_specific_match(rules, text: str) -> str | None:
    place = text.casefold()
    matches = (
        (len(marker), value)
        for markers, value in rules
        for marker in markers
        if marker.casefold() in place
    )
    return max(matches, key=lambda match: match[0], default=(0, None))[1]


def _match_country(texts):
    for text in texts:
        country = _most_specific_match(OVERSEAS_COUNTRIES + GREATER_CHINA_COUNTRIES, text)
        if country:
            return country
        if any(marker in text for marker in MAINLAND_MARKERS):
            return "中国内地"
    return None


def resolve_official_url(*texts) -> str | None:
    """Return the verified official page for the first recognised place."""
    return next((url for text in _clean_texts(texts)
                 if (url := _most_specific_match(OFFICIAL_URL_RULES, text))), None)


def resolve_province(*texts) -> str | None:
    """Return the province / region for the first recognised recorded place.

    Mainland provinces and municipalities resolve to their canonical name;
    Hong Kong / Macau / Taiwan resolve to ``中国港澳台`` and any explicitly
    listed overseas place resolves to ``海外``. Unknown places return ``None``
    instead of being guessed.
    """
    for text in _clean_texts(texts):
        if _most_specific_match(GREATER_CHINA_COUNTRIES, text):
            return "中国港澳台"
        if _most_specific_match(OVERSEAS_COUNTRIES, text):
            return "海外"
        province = _most_specific_match(PROVINCE_MARKERS, text)
        if province:
            return province
    return None


def official_search_site(location: str | None) -> str | None:
    """Search the known institution site for a recorded location."""
    url = resolve_official_url(location)
    if not url:
        return None
    target = urlsplit(url)
    # Keep public-agency listings scoped to the specific page.
    if target.hostname and any(part in target.hostname for part in (".gov.", ".gob.")):
        return f"{target.netloc}{target.path.rstrip('/')}"
    return target.netloc.removeprefix("www.")


def resolve_country(*texts, birth_texts=()) -> str | None:
    """Return the country / region a recorded place belongs to, or ``None``.

    Current recorded places take precedence; ``birth_texts`` are only a
    fallback so an overseas birth cannot override where a panda lives now.
    """
    country = _match_country(_clean_texts(texts))
    if country:
        return country
    return _match_country(_clean_texts(birth_texts))
