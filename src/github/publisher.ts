import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "../storage/database.js";
import type { AuditLog } from "../security/audit.js";
import { newId } from "../collector/eventModels.js";
import { logger } from "../app/logger.js";

const BRANCH_RE = /^evolution\/[a-z0-9][a-z0-9\-_./]*$/i;

export class GitHubPublisher {
  published = 0;

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly opts: {
      enabled?: boolean;
      branchPrefix?: string;
      localMirror?: string;
      repository?: string;
    } = {},
  ) {}

  get stats() {
    return { published: this.published };
  }

  private safeBranch(issueSlug: string): string {
    const slug = issueSlug.toLowerCase().replace(/[^a-z0-9\-_]/g, "-").slice(0, 60);
    const prefix = this.opts.branchPrefix ?? "evolution/";
    const branch = `${prefix}${slug}`.replace(/^\/+|\/+$/g, "");
    if (!BRANCH_RE.test(branch)) throw new Error(`Invalid evolution branch name: ${branch}`);
    if (branch === "main" || branch.split("/").includes("main")) {
      throw new Error("Refusing to target main");
    }
    return branch;
  }

  publishReport(opts: {
    reportId: string;
    title: string;
    fullReport: string;
    prompt: string;
    commitSha?: string | null;
    issueSlug?: string;
  }): Record<string, unknown> {
    const slug = opts.issueSlug || opts.reportId;
    const branch = this.safeBranch(slug);
    const mirror = this.opts.localMirror ?? "data/github_mirror";
    const target = join(mirror, branch.replace(/\//g, "_"));
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "README.md"), `# ${opts.title}\n\nBranch: \`${branch}\`\n`, "utf8");
    writeFileSync(join(target, "ANALYSIS.md"), opts.fullReport, "utf8");
    writeFileSync(join(target, "PROMPT.md"), opts.prompt, "utf8");
    if (opts.commitSha) {
      writeFileSync(join(target, "BASE_COMMIT.txt"), opts.commitSha, "utf8");
    }

    const pubId = newId("pub");
    let status = "local_only";
    if (this.opts.enabled && this.opts.repository) {
      status = "pending_remote";
      logger.info({
        msg: "github.remote_publish_skipped",
        reason: "GitHub App not configured in this environment",
      });
    }

    this.db.execute(
      `INSERT INTO github_publications
       (publication_id, report_id, repository, branch, commit_sha, publication_status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        pubId,
        opts.reportId,
        this.opts.repository || "local",
        branch,
        opts.commitSha ?? null,
        status,
      ],
    );
    this.audit.record("github_publish", {
      details: {
        publication_id: pubId,
        branch,
        status,
        report_id: opts.reportId,
      },
    });
    this.published += 1;
    logger.info({ msg: "github.published", branch, status, path: target });
    return { publication_id: pubId, branch, status, local_path: target };
  }
}
