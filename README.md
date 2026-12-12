# PandaAtlas | 熊猫万象

An educational edition of an AI-assisted encyclopedia verification and human review workbench, originally developed for an AI for Good challenge.

本仓为独立学习版，展示 AI Agent 如何完成百科知识采集、身份匹配、字段核验、证据管理、人工冲突审核与版本发布。不是公益机构的正式生产系统，不含机构授权底库、真实用户资料、真实媒体文件或部署凭据。现有原项目保持独立。

## Architecture

- **Frontend**: React 19, Vite, TypeScript, Tailwind CSS 4.
- **Backend**: FastAPI, Python 3.11, SQLite.
- **Agent**: LangGraph, model and search adapters, evidence-based verification.
- **Review**: field-level decisions, evidence provenance, human adjudication and publication records.

```mermaid
flowchart LR
  A[Structured entry] --> B[Retrieval and extraction]
  B --> C[Identity and field verification]
  C --> D[Evidence and conflict triage]
  D --> E[Human review]
  E --> F[Versioned publication or export]
```

## Local quick start

Use Python 3.11 and Node.js. Run from the repository root. Install dependencies in a new virtual environment:

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate
# macOS/Linux: source .venv/bin/activate
python -m pip install -r backend/requirements.txt
```

Copy `.env.example` to `.env`. For a **local-only synthetic demo**, change `PANDA_ALLOW_GUEST_DEMO`, `PANDA_SEED_DEMO` and `PANDA_INTAKE_DEMO_ENABLED` to `true`, and keep external model/search permissions disabled. For named-account operation configure your own signing secret and account JSON. Never put your real API keys into Git.

```bash
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
```

In a second terminal:

```bash
cd frontend
npm ci
npm run dev
```

Open http://127.0.0.1:5173 and http://127.0.0.1:8000/docs for the UI and API documentation. Select the local guest-demo entry in the workbench to browse synthetic batches; guest access is read-only. Synthetic fixtures are not actual panda records. The public encyclopedia pages that depend on an authorized legacy snapshot or media assets will have limited or empty content in this edition.

## Source map

| File | Purpose |
| --- | --- |
| backend/research_agent_graph.py | Agent workflow and orchestration |
| backend/active_research.py | Retrieval, extraction and candidate processing |
| backend/research_triage.py | Conflict triage |
| backend/verification.py | Evidence-based verification |
| backend/research_copilot.py | Review assistance |
| backend/store.py | Local persistence |
| frontend/src/components/ | Review workbench UI |
| frontend/src/public-wiki/ | Public encyclopedia UI |
| tests/ | Selected automated tests with synthetic fixtures |

## Tests

```bash
python -m pip install -r backend/requirements-dev.txt
python -m pytest tests -q
cd frontend
npm run build
```

The learning edition is a source snapshot, not a production service or security guarantee. Do not expose the local demo to the public internet. Real source data and credentials must be independently authorized.

## Release status

Pre-release review copy. Distribution and license selection are pending confirmation by the rights holder(s). Third-party packages retain their own licenses.
