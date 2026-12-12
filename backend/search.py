import re
from datetime import UTC, date, datetime
from hashlib import sha256
from typing import Callable, Protocol
from uuid import uuid4

import httpx
from pydantic import Field, HttpUrl

from .domain import EncyclopediaStatement, PandaEntity, TierRules, TrustedSource
from .models import Entry, Evidence, Input, RetrievalMode, Source
from .verification import collect, normalize


class SearchHit(Input):
    url: HttpUrl
    snippet: str = Field(default="", max_length=1500)
    published_on: date | None = None


class SearchResponse(Input):
    results: list[SearchHit] = Field(max_length=20)


class SearchProvider(Protocol):
    def search(self, query: str) -> list[SearchHit]: ...


class HttpSearchProvider:
    def __init__(self, client: httpx.Client, endpoint: HttpUrl, key: str):
        if endpoint.scheme != "https" or endpoint.username or endpoint.password or endpoint.fragment:
            raise ValueError("Search endpoint must use HTTPS")
        self.client = client
        self.endpoint = endpoint
        self.key = key

    def search(self, query: str) -> list[SearchHit]:
        with self.client.stream(
            "POST", str(self.endpoint), json={"query": query, "limit": 8},
            headers={"Authorization": f"Bearer {self.key}"}, follow_redirects=False,
        ) as response:
            response.raise_for_status()
            body = bytearray()
            for block in response.iter_bytes(chunk_size=8192):
                body.extend(block)
                if len(body) > 128_000:
                    raise ValueError("search_response_too_large")
        return SearchResponse.model_validate_json(bytes(body)).results


class MockTestProvider:
    def __init__(self, hits: list[SearchHit]):
        self.hits = hits

    def search(self, query: str) -> list[SearchHit]:
        return self.hits.copy() if query.strip() else []


def build_query(entity: PandaEntity, statement: EncyclopediaStatement) -> str:
    years = sorted(set(re.findall(r"(?<!\d)(?:19|20)\d{2}(?!\d)", f"{statement.as_of or ''} {statement.original_statement}")))
    return " ".join(dict.fromkeys(filter(None, [
        entity.name, f"谱系号{entity.studbook_id}" if entity.studbook_id else "",
        *entity.aliases[:5], statement.category, *years[:5],
    ])))[:360]


def approved_source(url: HttpUrl, whitelist: list[TrustedSource]) -> TrustedSource | None:
    if url.scheme != "https" or url.port != 443 or url.username or url.password or url.fragment:
        return None
    return next((rule for rule in whitelist if rule.authorized and rule.domain == url.host), None)


def fixed_hits(ledger_source: str | None) -> list[SearchHit]:
    result = []
    for link in re.findall(r"https://[^\s，；、<>\[\]()]+", ledger_source or ""):
        try:
            result.append(SearchHit(url=link.rstrip("。.,;")))
        except ValueError:
            continue
    return result


def retrieve(
    client: httpx.Client, entity: PandaEntity, statement: EncyclopediaStatement, entry: Entry,
    mode: RetrievalMode, sources: list[TrustedSource], rules: TierRules,
    provider: SearchProvider | None, priority: Callable[[TrustedSource], float] | None = None,
) -> tuple[list[Evidence], list[Source], dict[str, str]]:
    errors = {}
    if mode == "fixed_sources":
        hits = fixed_hits(statement.ledger_source)
    elif provider:
        try:
            hits = provider.search(build_query(entity, statement))
        except (httpx.HTTPError, ValueError):
            return [], [], {"search": "search_provider_failed"}
    else:
        return [], [], {"search": "search_provider_unconfigured"}
    evidence, visited = [], []
    seen: set[str] = set()
    candidates = []
    for hit in hits:
        address = str(hit.url)
        if address not in seen and (rule := approved_source(hit.url, sources)):
            seen.add(address)
            candidates.append((hit, rule))
        if len(candidates) >= 4:
            break
    if priority:
        candidates.sort(key=lambda item: priority(item[1]), reverse=True)
    for index, (hit, rule) in enumerate(candidates, 1):
        key = f"domain-{index}"
        source = Source(key=key, name=rule.name, url=hit.url, published_on=hit.published_on)
        if hit.snippet:
            evidence.append(Evidence(
                id=uuid4().hex, source_key=key, source_name=rule.name, source_url=hit.url,
                published_on=hit.published_on, retrieved_at=datetime.now(UTC),
                document_sha256=sha256(hit.snippet.encode()).hexdigest(), excerpt=normalize(hit.snippet), value="",
                evidence_kind="search_snippet", evidence_tier="C_unverified",
            ))
        visited.append(source)
        try:
            doc = collect(client, source, entry, {"statement": statement.category})
        except (httpx.HTTPError, LookupError, ValueError):
            errors[key] = "source_body_unavailable"
        else:
            for passage in doc["passages"]:
                excerpt = passage["text"]
                item = Evidence(
                    id=uuid4().hex, source_key=key, source_name=rule.name, source_url=hit.url,
                    # A search snippet timestamp is discovery metadata. The fetcher does not verify it.
                    published_on=source.published_on if mode == "test_fixture" else doc.get("published_on"),
                    retrieved_at=doc["retrieved_at"], document_sha256=doc["digest"], excerpt=excerpt, value=excerpt,
                    evidence_kind="test_fixture" if mode == "test_fixture" else "fetched_evidence",
                )
                item.evidence_tier = rules.grade(item, rule.trust_tier, direct=True)
                evidence.append(item)
    if not visited:
        errors["search"] = "no_authorized_candidates"
    return evidence, visited, errors
