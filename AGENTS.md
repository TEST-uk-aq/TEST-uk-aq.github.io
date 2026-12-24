# UK AQ website coding-agent rules

## Credential security and confidentiality

These mandatory rules apply to all agents, tasks and environments (TEST, LIVE and shared infrastructure), including local/editor, cloud and controller-managed sessions. They apply before any repository search, configuration inspection or diagnostic command.

- Never expose actual secrets or credential values in agent-visible tool input/output, transcripts, prompts, reports, logs, screenshots, code, Git history or other artefacts. This includes passwords, API keys, access/refresh tokens, private keys, signing secrets, credential-bearing URLs, cookies and authentication headers. Do not repeat partial secret values or fingerprints as a substitute for redaction.
- Never read or display populated `.env` files, credential stores, secret-bearing configuration, shell environment dumps or raw authentication responses into agent context. Do not use unrestricted recursive searches, `cat`, `printenv`, `env`, shell tracing or verbose diagnostics that could expose secrets. Being Git-ignored does not make a file safe to inspect.
- Restrict discovery to known safe, explicitly selected paths or tracked source and reviewed non-secret metadata; exclude populated `.env*` files, local/private configuration, credential files, backups, logs, transcripts and archives from broad searches. Use variable names from reviewed configuration templates, `env-vars-master.csv`, environment-target mappings and documented configuration interfaces instead. Do not assume tracked files or templates are automatically secret-free.
- If credential presence or authentication must be checked for an authorised operation, use a narrowly scoped process that reports only non-sensitive variable names, configured/missing status, success/failure and safe diagnostics. Filter or suppress stdout and stderr before they reach the agent or transcript; never rely on redaction after exposure. If safe output cannot be guaranteed, stop that inspection and request operator assistance.
- Authorised application processes may consume credentials through existing environment variables, secret stores or bindings and send them only to their intended authenticated provider as necessary. Never interpolate credential values into agent-generated commands, command-line arguments, URLs or tool requests; do not broaden access or transfer secrets across environments. These rules do not authorise any new operational access.
- If an accidental disclosure occurs, stop the offending operation immediately, report the affected credential names, environment, exposure surface and known scope without reproducing any values, and recommend appropriate containment/rotation to the operator. Do not independently rotate credentials, delete evidence or resume unsafe inspection.

These protections take precedence over general search and diagnostic instructions. The cross-system policy is recorded in `system_docs/documentation_contract.md` in TEST System Docs.

## Local UK AQ Luna development workflow

Use Luna MCP delegation when it is enabled and available, in accordance with the applicable delegation contracts. If Luna MCP is disabled (enabled = false) or unavailable, perform the task directly within the current session without attempting to reconnect, re-enable or troubleshoot Luna. Continue to use dev-toolbox independently for supported deterministic operations.

- Follow the authoritative TEST System Docs, starting with `system_docs/overnight_development/README.md` and its linked deterministic toolbox and two-Mac contracts for Luna-specific behaviour. These instructions do not override this repository's active domain, archive, credential or Git rules.
- When an archive is required, use local `archive_ensure` once for the exact bounded batch of eligible source paths before editing; a complete `{"status":"done"}` is sufficient. No routine status or verification call afterwards. Request additional paths before editing them. Do not create archives for exempt files. Where the tool is absent, not yet enabled, or cannot support the repository's archive convention/scope, use the existing authorised repository archive procedure. If it reports an integrity, pre-change evidence or conflict failure, resolve that failure before editing; never bypass a failed safety check or replace an existing first copy.
- Sol owns the original user task: understand requirements, design, maximise sensible delegation to the sole Pro Luna executor, independently review and complete the task. Prefer Luna for eligible implementation, investigation, authorised TEST operations and corrective rework wherever reliable and efficient; direct Sol work is the exception and should have a concise reason. Discover actual available capabilities from MCP and current contracts. Use only installed, enabled and operationally accepted capabilities or the authorised manual path; do not assume future capabilities are available.
- Apply the same verified task-specific TEST authority to Sol and delegated Luna. Delegation itself neither grants new authority nor requires extra routine approval. Preserve existing explicit authorisation for Git publication, deployments and remote mutations, and all credential, environment and repository restrictions. Do not self-register, expand scope or bypass missing approval.
- After successful delegated launch, use one blocking deterministic `job_wait` call for up to 1800 seconds (30 minutes). While waiting, do no model-driven polling, repeated status/report calls or unrelated work for this task. If still running on timeout, wait again as needed or return control; do not resubmit or edit the delegated checkout. If busy before launch, report it and permit an explicit later attempt. No automatic retry queue.
- Keep local and delegated edits uncommitted and unstaged unless separately authorised. Leave a delegated repository to Luna until confirmed invocation exit and verified handover. Independently review actual changes and applicable operational evidence; avoid duplicating successful checks without reason. The operator coordinates single-writer use; different repositories can be developed independently and local deterministic work does not require the Pro.
- This preference creates no new executor, archive, remote, provider, Git or LIVE authority. Do not launch a model for deterministic work or use the manager MCP to bypass controller-managed or Codex Cloud restrictions.

- Website archive requirements: use the shared lowercase `archive/YYYY-MM-DD/` convention, workflow destination `archive/YYYY-MM-DD/workflows/<workflow-name>.yml` (or approved feature snapshot), and website-specific archive eligibility. Until the local tool is confirmed to support these conventions for the exact requested paths, use the existing authorised archive procedure rather than accepting a generic done response as proof of website archival.

This file is the active repository-level agent instruction set. `AGENTS_BASE.md` is retained as older reference material and is **not** a mandatory/default read. Where it differs, this file and active `system_docs/` contracts take precedence.

## Scope and authority

- This is the TEST public website implementation repository. Do not inspect, modify or copy changes to LIVE unless the user explicitly asks for LIVE work.
- For website-only implementation, work here after selecting the relevant system contract.
- Before implementation read:
  1. this file;
  2. the `TEST-uk-aq/uk-aq-system-docs` repository in the current multi-repository workspace, starting at `system_docs/SYSTEM_OVERVIEW.md`;
  3. the relevant website/data area `README.md`;
  4. only the broad/narrow contracts selected by that router;
  5. the website files actually in scope.
- Use `website_ui/README.md` for page/presentation behaviour and `website_deployment/README.md` for Pages artefact/cache-busting/deployment-time asset identity. Add data-area contracts only when the task changes their semantics.
- Active `system_docs/` contracts are authoritative. Report conflicts rather than silently overriding them.
- Coding agents may read `system_docs/` in `TEST-uk-aq/uk-aq-system-docs` but MUST NOT edit/move/rename/delete it. Do not create or rely on local `ref_docs/` mirrors. If the system-docs repository is unavailable in the current workspace, report the missing prerequisite. Provide a concise Chat-mode documentation handover when implementation requires contract updates.

## Default operating mode

Default is focused TEST website code implementation.

Unless permitted by the environment-specific Git rules below or explicitly authorised for that specific operation, do **not**:

- create/amend commits, push, create branches or PRs except as permitted by the environment-specific Git rules below;
- deploy Pages, Workers or workflows;
- run SQL, migrations, backfills or other external data operations;
- modify Cloudflare, Supabase, R2, GitHub or other external settings;
- make changes in LIVE repositories.

When deployment/external action is required but not authorised, make repository changes only and provide exact manual commands, expected result, rollback notes and real TEST validation steps.

## Git and pull-request authorisation

The permitted Git workflow depends on where the agent is running.

### Local/editor agents

For agents operating in a local checkout, including VS Code Codex:

- A request to implement, fix, change or update code authorises the required bounded TEST working-tree edits without further confirmation.
- Leave implementation changes uncommitted in the local working tree for the user to inspect.
- Do not create or amend commits.
- Do not push any local commit or branch to GitHub.
- Do not create a pull request from the local checkout.
- Do not push directly to `main`.
- Fetching from remotes, inspecting remote branches and checking out an existing branch are permitted when needed for the requested task, provided unrelated local work is not overwritten or discarded.
- If the user explicitly requests a particular local Git operation in the current task, perform only that named operation. A request to implement code alone never authorises commit or push.

### Codex Cloud agents

For agents operating in Codex Cloud:

- A request to implement, fix, change or update TEST code authorises the bounded cloud working-tree edits needed for that task without further confirmation.
- For completed implementation work, create a working branch, commit the intended changes, push that branch and create a pull request targeting the TEST repository's `main` branch.
- If the task is already associated with an open pull request, update that existing PR branch instead of creating another PR.
- No separate post-implementation confirmation is required to create or update the PR.
- Never push directly to `main`.
- Never merge the pull request.
- Never deploy as a consequence of creating or updating the pull request.
- Stop after the PR has been created or updated and report the PR, branch and commit details.

### ChatGPT in Chat mode

For ChatGPT operating in Chat mode with repository/GitHub tools:

- A request to implement, fix, change or update TEST code, configuration or documentation authorises the bounded repository edits and commits needed for that task without further confirmation.
- For small, bounded, low-risk TEST changes, commit and push directly to the repository's `main` branch by default. No separate confirmation is required.
- Do not create a pull request by default. Create a PR only when the user explicitly asks for one in the current task.
- For larger, substantial, high-risk or broad cross-repository changes, do not write directly to `main` by default. Use a non-`main` branch, commit and push the changes there, then stop and report the branch unless the user explicitly authorises another Git action.
- If it is genuinely unclear whether a change is small and low-risk enough for direct `main`, prefer the non-`main` branch path.
- Never merge a pull request unless the user explicitly asks for the merge in the current task.
- Never deploy or perform remote operational/data mutations merely because repository changes were requested.

### Common restrictions

Local/editor agents and Codex Cloud agents must not push directly to `main` unless the user explicitly authorises that specific action in the current task.

ChatGPT in Chat mode may push small, bounded, low-risk TEST changes directly to `main` under the standing rule above. Direct-`main` writes for larger, substantial, high-risk or broad cross-repository changes still require explicit current-task authorisation.

No agent may merge a PR, deploy, modify LIVE, or perform remote operational/data mutations unless the user explicitly authorises that specific action in the current task.

The user may explicitly narrow the permitted Git behaviour for the current task; a narrower current-task instruction takes precedence over these defaults.

Authorisation from an earlier task does not carry forward for exceptional operations such as larger direct-`main` writes, merging, deployment, LIVE work or remote operational mutation.

## Validation policy

Before deployment, run only the smallest fast local structural checks required by the changed HTML/CSS/JavaScript/configuration, such as syntax/parsing or one directly relevant deterministic check.

Do not create new automated frontend suites, broad screenshot matrices or exhaustive viewport programmes by default. Add a targeted pre-deployment check only when the specific change genuinely requires it.

Functional/visual validation happens after deployment through real TEST pages and representative affected widths/interactions.

## Archive safety

- `archive/` paths are retired for active execution and asset references. Active HTML/CSS/JavaScript MUST NOT fall back to archived files.
- Before a substantial or high-risk change to active non-test implementation code, preserve the exact pre-change in-scope code under the repository's existing dated `archive/YYYY-MM-DD/` convention, preserving relative paths where practical.
- Materially significant GitHub Actions workflow or configuration changes are operational changes and require the exact pre-change workflow to be preserved as `archive/YYYY-MM-DD/workflows/<workflow-name>.yml`, or in a named feature snapshot beneath the dated directory when several files must be restored together.
- Workflow archives are not required for trivial dependency/version-only edits. They are required for substantial behavioural changes such as deployment strategy, schedules, target environments or resources, backup or migration orchestration, and retirement or replacement of a workflow capability.
- Archive each implementation or workflow file at most once per calendar day and reuse today's copy.
- Do not create code-style archive copies for documentation, tests/fixtures/test data, generated outputs, images/assets or other non-code files.
- Archive copies are reference/rollback only and MUST NOT be modified or referenced by active pages/tests/assets.

## Behaviour boundaries

- Do not duplicate API, AQI, WHO, Latest Snapshot, R2-history or cache semantics in website code merely to simplify a presentation change. Follow the relevant active data/system contract.
- Preserve shared modules/state owners defined by the active website contracts rather than creating desktop/mobile or page-local competing implementations.
- Public route/field/meaning changes require the owning system contract; presentation-only work must not silently alter data meaning.

## Reporting

After implementation report:

- files changed;
- relevant contract behaviour changed or preserved;
- structural checks run;
- manual deployment commands if required;
- post-deployment real TEST visual/operational validation;
- rollback implications;
- system-doc handover needed, if any.

If no implementation files changed, say so.

## Search

Prefer `grep` for text search/file discovery; do not use `rg` unless explicitly requested.
## Model and operational execution efficiency

Follow the common authority in `system_docs/documentation_contract.md#model-and-operational-execution-efficiency`; these bullets summarise its application here.

- Minimise unnecessary model inference during deterministic execution and waiting. Prefer deterministic scripts and tools for repetitive operations, evidence collection, calculations and log summaries.
- Do not repeatedly query remote storage, databases or other services just to establish routine progress. Use persistent logs and durable completion results for long-running deterministic work wherever practical.
- Prefer blocking waits or completion notifications. If neither is available, leave at least 30 minutes between routine AI-driven progress checks. Use shorter intervals only when needed for safety, failure investigation or timely operator intervention, and state the reason. This interval does not apply to deterministic health checks, lock heartbeats, allowance monitoring or other existing safety mechanisms.
- Keep tool output compact and relevant. Extract summaries and changes deterministically instead of repeatedly loading complete inventories, logs or reports into model context. Do not repeat completed inspections, investigations or preparation without a specific reason. Prefer a fresh conversation with a concise handover for a distinct major work stage where practical.

### Luna delegation efficiency

Follow `system_docs/overnight_development/contract.md#delegation-efficiency-and-future-refinements-18-december-2026` for Luna-specific authority and refinements.

- Delegate only when there is a reasonable expectation of reducing interactive model work or improving the result.
- After launch, use the existing blocking `job_wait` mechanism, normally with a 1,800-second timeout. Do not parallel-poll while it is active. If it returns while the job is still running, inspect status once and continue the bounded wait as appropriate.
- Preserve single-writer checkout ownership; do not duplicate delegated work. Independently review Luna's handover and investigate only specific outstanding evidence gaps.
- Do not automatically increase reasoning effort or turn limits after an unsuccessful delegated job. Report actual delegation outcomes and measured usage when available; do not invent savings.


## ProjMem and Development Tracker

**ProjMem project ID:** `uk-aq`

Use ProjMem when its MCP server is available, regardless of the coding agent or client being used.

- At the start of development tasks, retrieve the relevant project and repository context using `memory_brief`.
- Use `memory_tracker` to retrieve relevant Development Tracker tasks, `memory_search` for additional context and `memory_get` for individual records.
- Maintain existing task records using `memory_save` whenever meaningful progress, decisions, blockers, validation results or next actions change.
- Add agreed new tasks and update relevant task records before concluding development work or handing over to another agent.
- Update existing records rather than creating duplicate tasks. The Development Tracker index is generated from individual task records.
- Distinguish planning, implementation, structural validation, TEST deployment, TEST operational acceptance, LIVE promotion and LIVE operational verification.
- Never mark tasks complete without appropriate evidence.
- Distinguish verified findings, operator-reported outcomes and unverified assumptions.
- Record relevant commit references, workflow runs, dependencies, outstanding issues and next actions where available.
- ProjMem supplements but never overrides authoritative System Docs contracts, repository code or operational evidence.
- Never store credentials, secret values or sensitive configuration values. Explicitly non-sensitive configuration references may be retained with clear TEST/LIVE attribution, subject to the System Docs confidentiality policy.
- ProjMem access does not grant authority to modify application code, deploy services or perform LIVE operations.
- If ProjMem is unavailable or an update fails, explicitly report this in the handover. Never claim an unsuccessful update succeeded.
