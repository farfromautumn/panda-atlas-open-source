import json
import re
import socket
from collections.abc import Callable
from dataclasses import dataclass, field
from ipaddress import ip_address, ip_network
from posixpath import normpath
from threading import Lock
from time import monotonic, sleep
from unicodedata import normalize
from urllib.parse import parse_qs, urljoin, urlsplit
from urllib.robotparser import RobotFileParser
from xml.etree.ElementTree import ParseError

import httpx
from bs4 import BeautifulSoup
from defusedxml.ElementTree import fromstring
from defusedxml.common import DefusedXmlException

from . import ai_service
from .domain import date_iso
from .store import StoreError


MAX_PAGE_BYTES = 1_000_000
TUN_FAKE_IP_NETWORK = ip_network("198.18.0.0/15")
BING_URL = "https://www.bing.com/search?format=rss"
BING_CN_URL = "https://cn.bing.com/search?format=rss"
DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/"


def resolve_addresses(host: str, port: int) -> list[str]:
    return list(dict.fromkeys(row[4][0] for row in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)))


def public_url(value: str, *, https_only: bool = False) -> httpx.URL:
    try:
        url = httpx.URL(value)
        if (url.scheme not in ({"https"} if https_only else {"http", "https"}) or not url.host
                or url.userinfo or "@" in url.netloc.decode("ascii") or "\\" in value
                or any(ord(char) < 32 or ord(char) == 127 for char in value)):
            raise ValueError
        host = url.raw_host.decode("ascii").lower().rstrip(".")
        if not host or host == "localhost" or host.endswith((".localhost", ".local")) or "%" in host:
            raise ValueError
    except (httpx.InvalidURL, UnicodeError, ValueError):
        raise StoreError(422, "unsafe_url_forbidden") from None
    url = url.copy_with(host=host, fragment=None)
    return url if urlsplit(str(url)).path else url.copy_with(path="/")


def normalize_url(url: str) -> str:
    parsed = public_url(url)
    return str(parsed.copy_with(path=parsed.path.rstrip("/") or "/"))


def public_address(value: str, *, allow_fake_ip: bool = False) -> bool:
    address = ip_address(value)
    if address.version == 6 and address.ipv4_mapped:
        address = address.ipv4_mapped
    if allow_fake_ip and address.version == 4 and address in TUN_FAKE_IP_NETWORK:
        return True
    return (address.is_global and not address.is_multicast and not address.is_reserved
            and not (address.version == 6 and (address.is_site_local or address.sixtofour or address.teredo)))


def site_contains(base: str, target: httpx.URL) -> bool:
    site = httpx.URL(base)
    root = site.host.removeprefix("www.")
    prefix = normpath(site.path).rstrip("/")
    last_segment = prefix.rsplit("/", 1)[-1]
    if prefix and "." in last_segment:
        prefix = prefix.rsplit("/", 1)[0]
    path = normpath(target.path)
    return (target.host == root or target.host.endswith("." + root)) and (
        path == prefix or path.startswith(prefix + "/"))


@dataclass(frozen=True)
class SearchResult:
    url: str
    title: str = ""
    snippet: str = ""


@dataclass
class WebPage:
    url: httpx.URL
    links: list[tuple[str, str]]
    title: str
    text: str
    published_on: str | None
    directory_records: list[dict] = field(default_factory=list)
    navigation_only: bool = False
    listing_dates: list[tuple[str, str]] = field(default_factory=list)


class ResearchWeb:
    def __init__(self, *, transport: httpx.BaseTransport | None = None,
                 resolver: Callable[[str, int], list[str]] = resolve_addresses,
                 respect_robots: bool | None = None,
                 min_host_interval: float | None = None,
                 crawl_key_provider: Callable[[], str | None] | None = None,
                 crawl_provider_provider: Callable[[], str] | None = None,
                 before_request: Callable[[], None] | None = None, use_proxy: bool = True):
        self.transport = transport
        self.resolver = resolver
        self.respect_robots = (transport is None) if respect_robots is None else respect_robots
        self.min_host_interval = (0.2 if transport is None else 0.0) if min_host_interval is None else min_host_interval
        self.crawl_key_provider = crawl_key_provider
        self.crawl_provider_provider = crawl_provider_provider
        self.before_request = before_request
        self.use_proxy = use_proxy
        self._robots_cache: dict[str, RobotFileParser | None] = {}
        self._next_host_fetch: dict[str, float] = {}
        self._rate_lock = Lock()

    def _rate_limit(self, host: str) -> None:
        if self.min_host_interval <= 0:
            return
        host = host.lower().removeprefix("www.").rstrip(".")
        with self._rate_lock:
            current = monotonic()
            scheduled = max(current, self._next_host_fetch.get(host, current))
            self._next_host_fetch[host] = scheduled + self.min_host_interval
        if scheduled > current:
            sleep(scheduled - current)

    def _check_robots(self, url: httpx.URL) -> None:
        if not self.respect_robots:
            return
        origin = f"{url.scheme}://{url.netloc.decode('ascii')}"
        if origin not in self._robots_cache:
            try:
                _, _, raw = self.request("GET", public_url(f"{origin}/robots.txt"), timeout=3, max_bytes=131_072)
                parser = RobotFileParser()
                parser.parse(raw.decode("utf-8", errors="ignore").splitlines())
                self._robots_cache[origin] = parser
            except (httpx.HTTPError, StoreError, ValueError):
                self._robots_cache[origin] = None
        parser = self._robots_cache.get(origin)
        if parser is not None and not parser.can_fetch("PandaVillageResearch/1.0", str(url)):
            raise StoreError(403, "robots_txt_disallowed")

    def validate(self, value: str, *, https_only: bool = False) -> tuple[httpx.URL, list[str]]:
        url = public_url(value, https_only=https_only)
        host = url.raw_host.decode("ascii")
        resolved_domain = False
        try:
            addresses = [str(ip_address(host))]
        except ValueError:
            resolved_domain = True
            try:
                addresses = self.resolver(host, url.port or (443 if url.scheme == "https" else 80))
            except OSError:
                raise StoreError(422, "unsafe_url_forbidden") from None
        try:
            if not addresses or not all(public_address(item, allow_fake_ip=resolved_domain and self.use_proxy)
                                        for item in addresses):
                raise ValueError
        except ValueError:
            raise StoreError(422, "unsafe_url_forbidden") from None
        return url, addresses

    def request(self, method: str, url: httpx.URL, *, timeout: float, max_bytes: int,
                headers: dict | None = None, body: dict | None = None, redirects: bool = False,
                scope: Callable[[httpx.URL], bool] | None = None) -> tuple[httpx.URL, httpx.Headers, bytes]:
        deadline = monotonic() + timeout
        for _ in range(5):
            if scope and not scope(url):
                raise StoreError(422, "crawl_redirect_outside_site")
            url, addresses = self.validate(str(url))
            if redirects:
                self._check_robots(url)
                self._rate_limit(url.host)
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise httpx.ReadTimeout("request deadline")
            proxy = ai_service.select_proxy_for_url(str(url)) if self.use_proxy else None
            request_headers = {
                "User-Agent": "PandaVillageResearch/1.0", "Accept-Encoding": "gzip, deflate",
                "Host": url.netloc.decode("ascii"), **(headers or {}),
            }
            # Connect to a vetted IP while retaining the original HTTP Host and TLS identity.
            host = url.raw_host.decode("ascii")

            def proxy_tls_name(event: str, info: dict):
                if event == "proxy.start_tls.started":
                    info["server_hostname"] = host

            extensions = {"sni_hostname": host}
            if proxy and proxy.startswith(("http://", "https://")):
                extensions["trace"] = proxy_tls_name
            address = min(addresses, key=lambda item: ip_address(item).version)
            target = url if self.transport is not None else url.copy_with(host=address)
            if self.before_request:
                self.before_request()
            with httpx.Client(timeout=remaining, trust_env=False, proxy=proxy if self.transport is None else None,
                              transport=self.transport, follow_redirects=False) as client:
                with client.stream(method, target, headers=request_headers, json=body, extensions=extensions) as response:
                    if redirects and response.status_code in {301, 302, 303, 307, 308} and "location" in response.headers:
                        url = public_url(urljoin(str(url), response.headers["location"]))
                        continue
                    response.raise_for_status()
                    encoding = response.headers.get("content-encoding", "identity").strip().lower()
                    if encoding not in {"", "identity", "gzip", "x-gzip", "deflate"}:
                        raise ValueError("unsupported_content_encoding")
                    content = bytearray()
                    try:
                        for block in response.iter_bytes():
                            if monotonic() > deadline:
                                raise httpx.ReadTimeout("request deadline")
                            content.extend(block)
                            if len(content) > max_bytes:
                                raise ValueError("response_too_large")
                    except httpx.DecodingError:
                        raise ValueError("unsupported_content_encoding") from None
                    return url, response.headers, bytes(content)
        raise httpx.TooManyRedirects("redirect limit")

    @staticmethod
    def _parse_html_page(final: httpx.URL, raw_html: bytes | str, content_encoding: str | None = None) -> WebPage:
        soup = BeautifulSoup(raw_html, "html.parser", from_encoding=content_encoding if isinstance(raw_html, bytes) else None)
        title = soup.title.get_text(" ", strip=True)[:500] if soup.title else ""
        links = [(tag["href"], tag.get_text(" ", strip=True)[:500]) for tag in soup.select("a[href]")]
        links.extend((tag["href"], "下一页") for tag in soup.select("[rel~=next][href]"))
        dates = []
        for tag in soup.find_all("meta"):
            kind = str(tag.get("property") or tag.get("name") or tag.get("itemprop") or "").lower()
            if kind in {"article:published_time", "pubdate", "publishdate", "datepublished", "publication_date"}:
                dates.append(tag.get("content"))
        for tag in soup.find_all("time", limit=8):
            role = str(tag.get("itemprop") or "").lower()
            in_listing = tag.find_parent(["li", "tr", "dl"])
            if not in_listing and (role == "datepublished" or (not role and tag.find_parent("header"))):
                dates.append(tag.get("datetime") or tag.get_text(" ", strip=True))
        # This route is used by news sites where the article date is part of its pathname.
        dates.append(final.path if re.search(r"(?:19|20)\d{2}[-/]\d{1,2}[-/]\d{1,2}(?!\d)", final.path) else None)
        for element in soup.select("script, style, nav, footer, header, aside, noscript, template, form"):
            element.decompose()
        body = soup.find("article") or soup.find("main") or soup.body or soup
        text = "\n".join(line for line in body.stripped_strings if line)
        directory_records = extract_directory_records(body, final)
        navigation_only = bool(links and not directory_records and not any(
            piece.strip() and not piece.find_parent("a") for piece in body.strings
        ))
        date_line = re.match(r"^(?:发布时间|发布日期|发稿时间|来源时间)\s*[:：]?\s*((?:19|20)\d{2}[-/年]\d{1,2}[-/月]\d{1,2})", text)
        if date_line:
            dates.append(date_line[1])
        publication = next((value for raw in dates if isinstance(raw, str)
                            and (value := date_iso(raw)) and len(value) == 10), None)
        listing_dates = [
            (row.get_text(" ", strip=True), value)
            for row in body.find_all(["li", "tr"], limit=400) if not row.find(["li", "tr"])
            for value in link_listing_dates(row)
        ]
        return WebPage(final, links, title, text, publication, directory_records, navigation_only, listing_dates)

    def fetch_with_firecrawl(self, url: str, api_key: str, *, timeout: int = 15) -> WebPage:
        target, _ = self.validate(url)
        endpoint = public_url("https://api.firecrawl.dev/v1/scrape", https_only=True)
        _, _, content = self.request(
            "POST", endpoint, timeout=timeout, max_bytes=MAX_PAGE_BYTES * 2,
            headers={"Authorization": f"Bearer {api_key}"},
            body={"url": str(target), "formats": ["html", "markdown"]},
        )
        payload = json.loads(content)
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            raise ValueError("page_body_empty")
        if isinstance(data.get("html"), str) and data["html"].strip():
            return self._parse_html_page(target, data["html"], "utf-8")
        markdown = data.get("markdown") or data.get("content") or ""
        if isinstance(markdown, str) and markdown.strip():
            meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
            title = str(meta.get("title") or "")[:500]
            pub = date_iso(str(meta.get("publishedTime") or ""))
            return WebPage(target, [], title, markdown.strip(), pub)
        raise ValueError("page_body_empty")

    def fetch_with_playwright(self, url: str, *, timeout_ms: int = 15_000) -> WebPage:
        target, _ = self.validate(url)
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as exc:
            raise RuntimeError("playwright_unavailable") from exc
        proxy = ai_service.select_proxy_for_url(str(target))
        with sync_playwright() as p:
            launch_kwargs: dict = {"headless": True}
            if proxy:
                launch_kwargs["proxy"] = {"server": proxy}
            browser = p.chromium.launch(**launch_kwargs)
            try:
                context = browser.new_context(user_agent="PandaVillageResearch/1.0")
                page = context.new_page()
                page.set_default_timeout(timeout_ms)
                page.goto(str(target), wait_until="domcontentloaded", timeout=timeout_ms)
                try:
                    page.wait_for_load_state("networkidle", timeout=min(5_000, timeout_ms))
                except Exception:
                    pass
                final_url = page.url or str(target)
                rendered_html = page.content()
            finally:
                browser.close()
        final, _ = self.validate(final_url)
        return self._parse_html_page(final, rendered_html, "utf-8")

    def page(self, url: str, *, scope: Callable[[httpx.URL], bool] | None = None) -> WebPage:
        target = public_url(url)
        try:
            final, headers, content = self.request("GET", target, timeout=10, max_bytes=MAX_PAGE_BYTES,
                                                   redirects=True, scope=scope)
        except httpx.TimeoutException:
            final, headers, content = self.request("GET", target, timeout=10, max_bytes=MAX_PAGE_BYTES,
                                                   redirects=True, scope=scope)
        content_type = headers.get("content-type", "").lower()
        if content_type and not any(kind in content_type for kind in ("text/html", "xhtml", "text/plain")):
            raise ValueError("unsupported_content_type")
        encoding = re.search(r"charset\s*=\s*[\"']?([\w.-]+)", content_type)
        content_encoding = encoding[1] if encoding else None
        if not content_encoding:
            try:
                content.decode("utf-8")
            except UnicodeDecodeError:
                pass
            else:
                content_encoding = "utf-8"
        result = self._parse_html_page(final, content, content_encoding)
        if len(result.text.strip()) < 200 and len(result.links) < 8 and not js_fallback_blocked(result):
            provider = self.crawl_provider_provider() if self.crawl_provider_provider else None
            api_key = self.crawl_key_provider() if self.crawl_key_provider else None
            if provider in (None, "firecrawl") and api_key:
                try:
                    self._rate_limit(final.host)
                    rendered = self.fetch_with_firecrawl(str(final), api_key)
                    if (scope is None or scope(rendered.url)) and (
                        len(rendered.text.strip()) > len(result.text.strip()) or len(rendered.links) > len(result.links)
                    ):
                        return rendered
                except (httpx.HTTPError, StoreError, ValueError, KeyError, TypeError):
                    pass
            if provider in (None, "local_playwright") and self.transport is None:
                try:
                    self._rate_limit(final.host)
                    rendered = self.fetch_with_playwright(str(final))
                    if (scope is None or scope(rendered.url)) and (
                        len(rendered.text.strip()) > len(result.text.strip()) or len(rendered.links) > len(result.links)
                    ):
                        return rendered
                except Exception:
                    pass
        return result

    def search(self, provider: str, endpoint: str, key: str | None, query: str, timeout: int) -> list[SearchResult]:
        if provider == "builtin_public":
            return self.search_public(endpoint, query, timeout)
        headers = {"X-API-KEY": key} if provider == "serper" else {"Authorization": f"Bearer {key}"}
        body: dict = {"query": query, "limit": 12}
        target_endpoint = endpoint
        if provider == "bocha":
            body = {"query": query, "count": 12, "summary": True, "freshness": "noLimit"}
        elif provider == "tavily":
            body = {"query": query, "max_results": 12}
        elif provider == "serper":
            body = {"q": query, "num": 12}
        elif provider == "deepseek_search":
            trimmed = query.strip()[:128]
            body = {
                "query": trimmed,
                "ori_question": trimmed,
                "count": 12,
                "need_content": False,
            }
            if re.search(r"[\u4e00-\u9fff]", query):
                body["localization"] = "223.5.5.5"
            base = endpoint.rstrip("/")
            target_endpoint = base if base.endswith("/v1/tools/search") else f"{base}/v1/tools/search"
        try:
            _, _, content = self.request("POST", public_url(target_endpoint, https_only=True), timeout=timeout,
                                         max_bytes=MAX_PAGE_BYTES, headers=headers, body=body)
            data = json.loads(content)
            if provider == "bocha":
                code = data.get("code", 200)
                if str(code) in {"401", "403"}:
                    raise StoreError(502, "search_provider_auth")
                if str(code) != "200":
                    raise ValueError
                items = data["data"]["webPages"]["value"]
            elif provider == "serper":
                items = data.get("organic", []) if isinstance(data, dict) else None
            else:
                items = data["results"]
            if not isinstance(items, list):
                raise ValueError
            return [SearchResult(item.get("url") or item.get("link") or "", item.get("title") or item.get("name") or "",
                                 item.get("snippet") or item.get("summary") or item.get("content") or "")
                    for item in items[:30] if isinstance(item, dict)]
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise search_error(error) from None

    def search_public(self, endpoint: str, query: str, timeout: int) -> list[SearchResult]:
        empty_response = False
        last_error = StoreError(502, "search_provider_response")
        for address in dict.fromkeys((endpoint, BING_URL, BING_CN_URL, DUCKDUCKGO_URL)):
            url = public_url(address).copy_merge_params({"q": query})
            try:
                _, _, raw = self.request("GET", url, timeout=timeout, max_bytes=MAX_PAGE_BYTES)
                if address == DUCKDUCKGO_URL:
                    soup = BeautifulSoup(raw, "html.parser")
                    rows = []
                    for tag in soup.select(".result__a[href]", limit=30):
                        href = tag["href"]
                        parsed = urlsplit(urljoin(DUCKDUCKGO_URL, href))
                        if parsed.hostname in {"duckduckgo.com", "html.duckduckgo.com"}:
                            href = parse_qs(parsed.query).get("uddg", [""])[0]
                        container = tag.find_parent(class_="result")
                        snippet = container.select_one(".result__snippet") if container else None
                        rows.append(SearchResult(href, tag.get_text(" ", strip=True),
                                                 snippet.get_text(" ", strip=True) if snippet else ""))
                    if not rows and not soup.select_one(".no-results, .result--no-result"):
                        raise ValueError
                else:
                    rss = fromstring(raw)
                    if rss.tag.lower() != "rss":
                        raise ValueError
                    rows = [SearchResult(item.findtext("link", ""), clean_markup(item.findtext("title", "")),
                                         clean_markup(item.findtext("description", "")))
                            for item in rss.findall("./channel/item")[:30]]
                hits = [row for row in rows if row.url.startswith(("https://", "http://"))]
                if hits:
                    return hits
                empty_response = True
            except StoreError as error:
                last_error = error
            except (httpx.HTTPError, ValueError, ParseError, DefusedXmlException) as error:
                last_error = search_error(error)
        if empty_response:
            return []
        raise last_error


def clean_markup(value: str) -> str:
    return BeautifulSoup(value, "html.parser").get_text(" ", strip=True) if "<" in value else value.strip()


_HEADER_MAP = {
    "panda_name": re.compile(r"(?:^|\b)(?:name|panda|nom|名称|大熊猫|熊猫|姓名|个体)(?:\b|$)", re.I),
    "studbook_id": re.compile(r"(?:^|\b)(?:studbook|sb|id|谱系号?|编号)(?:\b|$)", re.I),
    "location": re.compile(r"(?:^|\b)(?:location|zoo|park|place|facility|venue|country|pays|lieu|parc|场馆|机构|动物园|基地|现居|地点|国家)(?:\b|$)", re.I),
    "birth": re.compile(r"(?:^|\b)(?:birth|born|dob|naissance|出生|出生日期|出生年份)(?:\b|$)", re.I),
    "gender": re.compile(r"(?:^|\b)(?:gender|sex|sexe|性别)(?:\b|$)", re.I),
}
_YEAR_RE = re.compile(r"\b((?:19|20)\d{2})\b")
_STBK_RE = re.compile(r"(?:谱系号?|studbook(?:\s*id)?|SB|#)\s*[:：#]?\s*([A-Z]?\d{2,6})\b", re.I)
_LATIN_WORD_RE = re.compile(r"\b[A-Za-zÀ-ÿ]{3,}\b")
_DATE_ONLY_RE = re.compile(
    r"^(?:(?:\d{4}[-/.年]\s*)?\d{1,2}[-/.月]\s*\d{1,2}日?|\d{4}[-/.年](?:\d{1,2}月?)?|[\d\s\-/.:：年月日号]+)$"
)
_NEWS_DATE_EDGE_RE = re.compile(
    r"(?:^\s*(?:\d{4}[-/.]\s*)?\d{1,2}[-/.]\d{1,2}\b|\b(?:\d{4}[-/.]\s*)?\d{1,2}[-/.]\d{1,2}\s*$)"
)
_ADMIN_NEWS_RE = re.compile(
    r"(?:公示|决算|预算|会议|研讨|工作会|培训|喜报|征集|用车|公务|通知|公告|招标|采购|党建|"
    r"党委|党支部|党课|理论学习|专题学习|集中学习|中心组|主题教育|意识形态|宣讲|"
    r"自律|公约|视听|宣传月|宣传周|"
    r"调研|座谈|简报|招聘|录用|任免|表彰|督查|验收|评审|批复|纪要|印发|转发|召开|举办|开展|"
    r"公益项目|教育项目|项目启动|政策解读|安全防线|汛期|全面筑牢|对标|工作部署|首次亮相|"
    r"实施方案|工作方案|行动计划|贯彻落实|^关于.{3,}|"
    r"\b(?:press release|policy|project|meeting|conference|workshop|projet|réunion|communiqué)\b)", re.I,
)
_DOMAIN_NAME_RE = re.compile(
    r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:[/:?#]\S*)?$", re.I
)
_FIELD_LABEL_NAMES = frozenset({
    "born", "birth", "birth date", "birthday", "date of birth", "dob",
    "sex", "gender", "location", "place", "current place", "current location",
    "life status", "status", "age", "studbook", "studbook number", "name",
    "mother", "father", "né", "née", "sexe", "lieu actuel", "statut vital", "nom",
    "出生", "出生日期", "出生年份", "生日", "性别", "地点", "位置", "现居", "现居地",
    "所在地", "生存状态", "状态", "年龄", "谱系号", "编号", "名称", "姓名", "名字",
    "母亲", "父亲",
})
_HTTP_ERROR_PAGE_RE = re.compile(
    r"(?:"
    r"\bhttp\s*(?:error\s*)?(?:4\d{2}|5\d{2})\b"
    r"|\b(?:4\d{2}|5\d{2})\s*(?:error|bad gateway|service unavailable|not found|internal server error|forbidden|gateway time-?out)\b"
    r"|bad gateway|service unavailable|internal server error|gateway time-?out"
    r"|page not found|页面不存在|页面未找到|找不到页面|访问出错"
    r")", re.I,
)
_PANDA_HINT_RE = re.compile(r"熊猫|panda", re.I)
_NAV_WORDS = frozenset({
    "首页", "上一页", "下一页", "尾页", "更多", "详情", "查看", "点击查看", "返回",
    "登录", "注册", "关于我们", "联系我们", "新闻动态", "工作动态", "通知公告",
    "政务公开", "信息公开", "专题专栏", "图片新闻", "视频新闻", "媒体报道", "全部",
    "目录", "列表", "新闻", "动态", "公告", "通知", "home", "next", "prev",
    "previous", "more", "details", "index", "menu", "search", "login",
})
BIRTH_CONTEXT = re.compile(
    r"(?:出生(?:日期|时间|年份|于|在)?|生于|诞生|\b(?:born|dob|date of birth|birth date|date de naissance|n[ée]e?)\b)",
    re.I,
)


_NEWS_HEADLINE_RE = re.compile(
    r"(?:今日|昨日|启程|前往|抵达|乘机|亮相|迎来|正式|顺利|开启|旅居|回国|报道|发布)"
)
_NEWS_PANDA_PREFIX_RE = re.compile(r"^(?:大熊猫|熊猫)")
_NEWS_QUOTES_RE = re.compile(r'["\'“”‘’「」《》]')


def is_valid_panda_name(name: str | None) -> bool:
    if not name:
        return False
    cleaned = " ".join(normalize("NFKC", name).split())
    if not cleaned or len(cleaned) > 40:
        return False
    if (_DATE_ONLY_RE.fullmatch(cleaned) or _NEWS_DATE_EDGE_RE.search(cleaned)
            or cleaned.lower() in _NAV_WORDS or _ADMIN_NEWS_RE.search(cleaned)
            or _NEWS_HEADLINE_RE.search(cleaned)):
        return False
    if _NEWS_PANDA_PREFIX_RE.match(cleaned) and (len(cleaned) > 8 or _NEWS_QUOTES_RE.search(cleaned)):
        return False
    if cleaned.casefold() in _FIELD_LABEL_NAMES or _DOMAIN_NAME_RE.match(cleaned):
        return False
    if "://" in cleaned or cleaned.lower().startswith("www."):
        return False
    return bool(re.search(r"[A-Za-zÀ-ÿ\u4e00-\u9fff]", cleaned))


def js_fallback_blocked(page: WebPage) -> bool:
    if _HTTP_ERROR_PAGE_RE.search(f"{page.title}\n{page.text[:200]}"):
        return True
    if (page.url.path or "/") != "/":
        return False
    return not _PANDA_HINT_RE.search(f"{page.url.host or ''} {page.title}")


def _has_foreign_text(value: str) -> bool:
    latin_words = _LATIN_WORD_RE.findall(value)
    cjk_chars = len(re.findall(r"[\u4e00-\u9fff]", value))
    return len(latin_words) >= 2 and cjk_chars < len(latin_words)


def _normalize_gender(value: str | None) -> str | None:
    if not value:
        return None
    low = value.strip().lower()
    if low in {"f", "female", "femelle", "雌", "母", "雌性"}:
        return "雌性"
    if low in {"m", "male", "mâle", "雄", "公", "雄性"}:
        return "雄性"
    return None


def link_listing_dates(row) -> set[str]:
    if not row.find("a", href=True):
        return set()
    metadata = [str(part).strip() for part in row.strings if not part.find_parent("a")]
    if any(BIRTH_CONTEXT.search(part) for part in metadata):
        return set()
    return {value for part in metadata if _DATE_ONLY_RE.fullmatch(part) and (value := date_iso(part)) and len(value) == 10}


def _parse_record_text(raw_text: str, detail_url: str | None, preset: dict | None = None, *, structured_table: bool = False,
                       listing_dates: frozenset[str] | set[str] = frozenset()) -> dict | None:
    if not structured_table and _ADMIN_NEWS_RE.search(raw_text):
        return None
    rec: dict = {
        "panda_name": None,
        "studbook_id": None,
        "location": None,
        "birth_date": None,
        "birth_year": None,
        "gender": None,
        "detail_url": detail_url,
        "raw_text": raw_text[:600],
    }
    if preset:
        rec.update({k: v for k, v in preset.items() if v})
    if not rec["studbook_id"]:
        stbk = _STBK_RE.search(raw_text)
        if stbk:
            rec["studbook_id"] = stbk[1]
    if not rec["gender"]:
        for token in re.findall(r"(?:雌性|雄性|female|male|femelle|mâle)", raw_text, re.I):
            g = _normalize_gender(token)
            if g:
                rec["gender"] = g
                break
    parse_text = re.sub(r"\s+(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\s*$", "", raw_text) if listing_dates else raw_text
    if not rec["panda_name"] or not rec["location"]:
        sep_match = re.match(r"^([^:：\-—]{2,60}?)\s*(?:[:：]|(?<!\d)[\-—](?!\d))\s*(.+)$", parse_text)
        if sep_match and not _DATE_ONLY_RE.fullmatch(sep_match[1].strip()):
            left, right = sep_match[1].strip(), sep_match[2].strip()
            if not rec["location"] and any(k in left.lower() for k in ("zoo", "parc", "park", "base", "基地", "动物园", "中心", "园", "馆")):
                rec["location"] = left[:120]
                if not rec["panda_name"]:
                    cand_name = re.split(r"[,，、(/（]", right)[0].strip()
                    if is_valid_panda_name(cand_name):
                        rec["panda_name"] = cand_name
            elif not rec["panda_name"]:
                cand_name = re.sub(r"\s*[（(].*?[)）]", "", left).strip()
                if is_valid_panda_name(cand_name):
                    rec["panda_name"] = cand_name
    if not rec["panda_name"] and preset and preset.get("_link_text"):
        cand = re.sub(r"\s*[（(].*?[)）]", "", preset["_link_text"]).strip()
        if is_valid_panda_name(cand):
            rec["panda_name"] = cand
    if not is_valid_panda_name(rec["panda_name"]):
        return None
    if not rec["birth_year"] and (label := BIRTH_CONTEXT.search(raw_text)):
        birth_text = re.match(r"\s*[:：]?\s*((?:18|19|20)\d{2}[^，。；;]*)", raw_text[label.end():])
        if birth_text and (iso := date_iso(birth_text[1])) and iso not in listing_dates:
            rec["birth_year"] = iso[:4]
            if len(iso) == 10:
                rec["birth_date"] = iso
    has_structured = bool(rec["panda_name"] and (rec["location"] or rec["birth_date"] or rec["birth_year"] or rec["gender"] or rec["studbook_id"]))
    if not has_structured:
        return None
    rec["needs_ai"] = (not has_structured) or _has_foreign_text(raw_text)
    return rec


def _resolve_href(tag, base_url: httpx.URL) -> str | None:
    link = tag.find("a", href=True)
    if not link:
        return None
    try:
        resolved = public_url(urljoin(str(base_url), link["href"]))
    except StoreError:
        return None
    if resolved.path.lower().endswith((".pdf", ".jpg", ".jpeg", ".png", ".gif", ".css", ".js", ".mp4", ".zip")):
        return None
    return str(resolved)


def extract_directory_records(body, base_url: httpx.URL) -> list[dict]:
    records: list[dict] = []
    seen_text: set[str] = set()
    for table in body.find_all("table", limit=20):
        rows = table.find_all("tr", limit=200)
        if not rows:
            continue
        col_roles: list[str | None] = []
        first_cells = rows[0].find_all(["th", "td"])
        if rows[0].find("th") or any(
            any(pat.search(c.get_text(" ", strip=True)) for pat in _HEADER_MAP.values())
            for c in first_cells
        ):
            for cell in first_cells:
                header_text = cell.get_text(" ", strip=True)
                role = next((name for name, pat in _HEADER_MAP.items() if pat.search(header_text)), None)
                col_roles.append(role)
            data_rows = rows[1:]
        else:
            data_rows = rows
        for tr in data_rows:
            cells = tr.find_all(["td", "th"])
            if not cells:
                continue
            cell_texts = [" ".join(c.stripped_strings) for c in cells]
            raw_text = " ".join(t for t in cell_texts if t)
            if not raw_text or raw_text in seen_text:
                continue
            preset: dict = {}
            for idx, text in enumerate(cell_texts):
                if not text or idx >= len(col_roles):
                    continue
                role = col_roles[idx]
                if role == "panda_name":
                    preset["panda_name"] = text[:80]
                elif role == "studbook_id":
                    preset["studbook_id"] = text[:24]
                elif role == "location":
                    preset["location"] = text[:120]
                elif role == "birth":
                    iso = date_iso(text)
                    if iso and len(iso) == 10:
                        preset["birth_date"] = iso
                        preset["birth_year"] = iso[:4]
                    elif yr := _YEAR_RE.search(text):
                        preset["birth_year"] = yr[1]
                elif role == "gender":
                    preset["gender"] = _normalize_gender(text) or text[:20]
            seen_text.add(raw_text)
            parsed = _parse_record_text(raw_text, _resolve_href(tr, base_url), preset,
                                        structured_table=bool(col_roles), listing_dates=link_listing_dates(tr))
            if parsed is not None:
                records.append(parsed)
                if len(records) >= 100:
                    return records

    for li in body.find_all("li", limit=200):
        if li.find("li"):
            continue
        raw_text = " ".join(li.stripped_strings)
        if not raw_text or len(raw_text) < 4 or len(raw_text) > 600 or raw_text in seen_text:
            continue
        detail_url = _resolve_href(li, base_url)
        if not (detail_url or _STBK_RE.search(raw_text) or _YEAR_RE.search(raw_text) or ":" in raw_text or "：" in raw_text):
            continue
        link_tag = li.find("a", href=True)
        preset = {"_link_text": link_tag.get_text(" ", strip=True)} if link_tag else None
        seen_text.add(raw_text)
        parsed = _parse_record_text(raw_text, detail_url, preset, listing_dates=link_listing_dates(li))
        if parsed is not None:
            records.append(parsed)
            if len(records) >= 100:
                break
    return records


def search_error(error: Exception) -> StoreError:
    if isinstance(error, httpx.HTTPStatusError) and error.response.status_code in {401, 403}:
        return StoreError(502, "search_provider_auth")
    if isinstance(error, httpx.TimeoutException):
        return StoreError(502, "search_provider_timeout")
    if isinstance(error, httpx.ProxyError):
        return StoreError(502, "search_provider_proxy")
    if isinstance(error, httpx.RequestError):
        return StoreError(502, "search_provider_connection")
    return StoreError(502, "search_provider_response")
