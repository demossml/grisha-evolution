"""GitHub Publisher — publish reports only to evolution/* branches (TZ §17).

v1.0: local filesystem mirror + optional real GitHub App integration.
Hard constraints: never write to main, never merge, never touch Production.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import structlog

from storage.database import Database
from security.audit import AuditLog

logger = structlog.get_logger(__name__)

BRANCH_RE = re.compile(r"^evolution/[a-z0-9][a-z0-9\-_./]*$", re.I)


class GitHubPublisher:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        *,
        enabled: bool = False,
        branch_prefix: str = "evolution/",
        local_mirror: Path | None = None,
        repository: str = "",
    ) -> None:
        self.db = db
        self.audit = audit
        self.enabled = enabled
        self.branch_prefix = branch_prefix
        self.local_mirror = local_mirror or Path("data/github_mirror")
        self.repository = repository
        self._published = 0

    @property
    def stats(self) -> dict:
        return {"published": self._published}

    def _safe_branch(self, issue_slug: str) -> str:
        slug = re.sub(r"[^a-z0-9\-_]", "-", issue_slug.lower())[:60]
        branch = f"{self.branch_prefix}{slug}".strip("/")
        if not BRANCH_RE.match(branch):
            raise ValueError(f"Invalid evolution branch name: {branch}")
        if "main" in branch.split("/") or branch == "main":
            raise ValueError("Refusing to target main")
        return branch

    async def publish_report(
        self,
        *,
        report_id: str,
        title: str,
        full_report: str,
        prompt: str,
        commit_sha: str | None = None,
        issue_slug: str | None = None,
    ) -> dict[str, Any]:
        slug = issue_slug or report_id
        branch = self._safe_branch(slug)

        # Always write local mirror (works offline)
        target = self.local_mirror / branch.replace("/", "_")
        target.mkdir(parents=True, exist_ok=True)
        (target / "README.md").write_text(f"# {title}\n\nBranch: `{branch}`\n", encoding="utf-8")
        (target / "ANALYSIS.md").write_text(full_report, encoding="utf-8")
        (target / "PROMPT.md").write_text(prompt, encoding="utf-8")
        if commit_sha:
            (target / "BASE_COMMIT.txt").write_text(commit_sha, encoding="utf-8")

        from uuid import uuid4
        from datetime import datetime, timezone

        pub_id = f"pub_{uuid4().hex[:12]}"
        status = "local_only"
        if self.enabled and self.repository:
            # Real GitHub push would go here via GitHub App (not configured by default)
            status = "pending_remote"
            logger.info("github.remote_publish_skipped", reason="GitHub App not configured in this environment")

        await self.db.execute(
            """
            INSERT INTO github_publications
            (publication_id, report_id, repository, branch, commit_sha, publication_status)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (pub_id, report_id, self.repository or "local", branch, commit_sha, status),
        )
        await self.db.commit()
        await self.audit.record(
            "github_publish",
            details={"publication_id": pub_id, "branch": branch, "status": status, "report_id": report_id},
        )
        self._published += 1
        logger.info("github.published", branch=branch, status=status, path=str(target))
        return {"publication_id": pub_id, "branch": branch, "status": status, "local_path": str(target)}
