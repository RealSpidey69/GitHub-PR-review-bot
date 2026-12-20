# Diff Review Bot

A GitHub App that posts optional inline review comments on added pull-request lines. It looks for concrete correctness issues, missing tests, and actionable style issues. The worker uses an OpenAI-compatible chat endpoint and posts a GitHub **COMMENT** review.

## Configure a GitHub App

1. Create an App in GitHub's developer settings and enable webhooks. Set its HTTPS webhook URL to `https://your-host.example/webhooks/github`. Create a webhook secret and save it securely.
2. Grant **Pull requests: Read and write** and **Contents: Read** repository permissions. Subscribe to **Pull request** events. GitHub grants metadata read access by default.
3. Generate an App private key, keep the file outside the repository, and install the App on the repositories you intend to review. The bot login is the App slug followed by `[bot]`.
4. Run the server on Node.js 24.4 or later behind your HTTPS endpoint. Use a persistent filesystem for its SQLite database.

```sh
npm ci
node --env-file=.env src/server.js
```

Supply these environment settings through `.env` or your process manager.

| Variable | Purpose |
| --- | --- |
| GITHUB_APP_ID | Numeric App ID. |
| GITHUB_PRIVATE_KEY_FILE | Path to the GitHub-generated PEM. |
| GITHUB_BOT_LOGIN | Exact review bot login, including `[bot]`. |
| GITHUB_WEBHOOK_SECRET | Shared webhook secret. |
| LLM_MODEL | Model supporting the OpenAI-compatible JSON response format. |
| LLM_API_KEY | Provider credential when required. |
| LLM_BASE_URL | Defaults to `https://api.openai.com/v1`. |
| DB_PATH | Defaults to `data/reviews.sqlite`. |
| HOST and PORT | Default to `127.0.0.1` and `3700`. |

The server handles opened, reopened, synchronized, and ready-for-review PRs. Drafts are skipped. A qualifying webhook returns 202 after queueing. The app uses GitHub installation credentials only for the target repository operations.

## Repository rules

Commit `.reviewbot.yml` to the branch a pull request targets. The worker reads the file at the current base SHA, so changes proposed in the pull request take effect after they land on the base. An absent file uses defaults. An invalid file stops the review. See the root config for an example.

| Key | Purpose and default |
| --- | --- |
| enabled | Set false to pause reviews. Default true. |
| include and exclude | Repository-relative globs. Includes default to all files. Excludes cover vendored code, dependencies, dist output and package-lock.json. |
| categories | Any of bug, test, style. All three are enabled by default. |
| max_files | Maximum reviewed files, default 8. |
| max_file_bytes | Skip a file whose head version exceeds this size, default 200,000 bytes. Files whose metadata is unavailable are skipped. |
| max_patch_bytes | Skip a diff over this size, default 10,000 bytes. |
| max_changed_lines | Skip files with more changed lines, default 250. |
| max_comments | Maximum inline comments, default 8. |

The worker additionally limits the aggregate patch size, metadata lookups, and files enumerated per PR. It skips binary files, removed files, and missing or incomplete patches. Added lines are reconstructed from unified diff hunks. A finding must name one of those exact right-side lines and an enabled category. The bot emits at most one comment per line.

## Delivery and data

```mermaid
flowchart LR
  GitHub -->|Signed webhook| Server[Node HTTP server]
  Server --> Queue[(SQLite job queue)]
  Queue --> Worker
  Worker -->|Base policy, metadata, PR diff| GitHub
  Worker -->|Limited diff batch| Model[Configured LLM]
  Model -->|Findings| Worker
  Worker -->|Validated line comments| GitHub
```

The server verifies HMAC-SHA256 over the raw request bytes before parsing. Job keys include repository ID, PR number and head commit. The queue claims work with a lease and retries transient failures up to four attempts with exponential backoff. If a process dies, a later worker can reclaim the job after the lease expires. Run one process per SQLite file for this deployment. Queue rows are retained for deduplication and diagnosis. Use SQLite to inspect failed rows with the following query.

```sql
SELECT key, attempts, error FROM jobs WHERE state = 'failed';
```

Before posting, the worker checks the PR is still open at the same head and base. A review marker and bot identity prevent most duplicate posts after an ambiguous response. GitHub does not offer an idempotency key for review creation, so an ambiguous response can still produce a duplicate if the earlier review is not visible during the retry.

The provider receives filenames, limited patches, and allowed line numbers. Enable the app only where sending those diffs to the selected provider is permitted. The app does not run repository code or apply edits. The prompt treats diffs as untrusted data, and the worker filters output against the actual diff. Inline comments still require human judgment.

## Contributing

Run `npm test` before opening a PR. The tests use SQLite, a real local webhook server, and mock GitHub and model responses. They cover signature validation, queue recovery, diff mapping, oversized-file filtering, stale-head protection, and review posting. Live GitHub registration and live provider credentials are deployment steps.

Small contributions can start with diff-parser fixtures for GitHub edge cases, documentation improvements, or additional queue recovery tests. Keep proposed changes covered by a fixture or a reproducible test.
