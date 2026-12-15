Runbook for a read-only investigation of a Tencent Cloud alert posted to Feishu: parse the alert, find the environment, follow the playbook for its type, report evidence.

This is the generic example shipped with dsh-superagent. Replace the environment mapping in section 2 and the playbook in section 3 with your own alert groups, metrics and environments before you deploy it.

## 1. Parse the alert

Before investigating, run `dsh-oncall known <words>` with the alarm's identifying words, such as its policy name, provider, model or page path (`dsh-oncall known ProviderHighFailureRate panda`): it prints the known open issues the daily ticket digest keeps that mention one of them in full, and the others by title; when a title looks related, run `dsh-oncall known` with a word of it. When the alarm matches one, confirm with one or two queries that the cause is unchanged and what is new, answer with 已知问题：<title> and its first-seen time in **结论**, and stop the investigation there; still check and associate any matching fix proposal or verify a matching released fix under section 7. Investigate in full only when the evidence shows a different cause.

The alert chat receives these formats; the trigger text is the message rendered as plain text.

- **Tencent Cloud Observability card** (title `🟥腾讯云可观测平台告警` firing, `🟩腾讯云可观测平台告警` recovered). The second line names the kind (`…的Prometheus告警`, `…的云产品监控告警`, CLS for 日志服务) and the status: `已触发` (firing), `持续触发` (still firing, a periodic repeat), `已恢复` / `恢复` (recovered).
  - Prometheus fields: `告警内容` (the rule's description), `告警对象` (the rule's summary with the current value, such as `供应商 provider-a 流量突增（当前 6.41 req/s）`), `告警策略` (`<group>/<alert name>`, such as `example_alerts_p2/ProviderQPSSpike`), `时间：触发时间: … (UTC+08:00)` with `恢复时间` or `持续时间`, and a Grafana dashboard link whose variables name the labels.
  - Cloud Monitor fields: `告警内容` (`<product> | <metric> <condition>`), `告警对象` (instance id first, then 实例名 and the IP), `当前数据`, `项目|地域`, `告警策略`, `触发时间`, `持续时长`, `恢复时间`.
- **CLS text notice**: `告警策略`, `通知类型` (告警 or 恢复), `日志主题`, `地域`, `触发条件`, `开始时间`, `持续时间`, `详情链接`.
- **Site fallback page** (`【兜底页告警】`): `类型` (404 页面不存在 or 页面错误), `页面`, `来源`, `错误`, `UA`, `IP`, `时间`.

The host ignores recoveries before you see them; if your alert has recovered meanwhile, still report what happened while it fired. Times are Asia/Shanghai (UTC+08:00) unless the alert says otherwise; pass them to `--from` and `--to` as ISO-8601 with `+08:00`, or as epoch milliseconds.

## 2. Find the environment

Run `dsh-oncall envs`. It lists each environment's name, its tools (`cls`, `prom`, `monitor`, `kube`, `grafana`) and the facts that route an alert to it: the operator's `description`, `clsRegion`, `clsTopics` (topic names), `monitorRegion` and `kubeNamespace`; never credentials, topic ids or endpoints. Match the alert's region, topic or Prometheus group against those facts. Example mapping; replace it with yours, or write it into each environment's `DESCRIPTION`:

- Cloud Monitor `项目|地域`: the region names the environment, for example 新加坡 → `prod-a` (`ap-singapore`).
- Prometheus groups: a naming convention per environment, for example `example_alerts_*` → `prod-a`, `example_region_b_alerts/*` → `prod-b`.
- CLS: the region and topic of the notice.

When `envs` lists no matching environment, or not the tool a step needs, that environment or tool is not configured for you: skip that step and say so in **未确认**; never guess its result. Do not search the filesystem or the environment for credential files, kubeconfigs or keys, and do not set `DSH_ONCALL_CONFIG_DIR` yourself.

## 3. Playbook by alert

Rerun the rule's expression over the alert window with `dsh-oncall prom --env <env> range --query '<PromQL>' --from <trigger time - 30m> --to <now or recovery> --step 60`, then the neighbouring signals, then confirm in logs. The table shows the kind of entry to write for each of your alert rules; the metric names are examples.

| Alert | Rule (fires when) | Then check |
| --- | --- | --- |
| ProviderQPSSpike | `sum by(provider) (rate(app_provider_request_total[3m])) > … offset 15m * 3`, for 3m | Which other provider's QPS fell, or its failure rate or latency rose, in the same 15 minutes. A matching drop is a fallback shift; the cause is the failing provider. No drop: a traffic surge, check traffic by model or by customer |
| ProviderLatencySpike | `histogram_quantile(0.95, sum by(le, provider) (rate(app_provider_latency_seconds_bucket[10m]))) > 45`, for 5m | The same quantile by `le, provider, model` to find the slow model; the provider's failure rate and 429s; whether other providers of that model are fast |
| ProviderHighFailureRate | failed / all requests of a provider over 5m > 30 %, for 5m | Errors by `error_code, model` (401/403 credentials, 429 limits, 5xx upstream); CLS errors of that provider |
| PodCrashLooping, ContainerOOMKilled | `kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"}` / `…last_terminated_reason{reason="OOMKilled"}` | Section 5: describe the pod, previous logs, events, rollout history; memory working set vs limit (`container_memory_working_set_bytes`) |
| HighMemoryUsage | `process_resident_memory_bytes > 2e9`, for 5m | RSS trend over 6 h (leak vs spike), pod restarts, traffic at the same time |

For any other Prometheus alert, read its expression with `dsh-oncall prom --env <env> rules`, rerun it, and check the same neighbouring signals.

**Cloud Monitor MySQL** (`云数据库-MySQL-…`, object `cdb-…`): read the instance's metrics over the last 6 h, one call per metric, with `dsh-oncall monitor --env <env> --action GetMonitorData --params '{"Namespace":"QCE/CDB","MetricName":"MemoryUseRate","Period":300,"StartTime":"<ISO>","EndTime":"<ISO>","Instances":[{"Dimensions":[{"Name":"InstanceId","Value":"<cdb-id>"}]}]}'` for `MemoryUseRate`, `CpuUseRate`, `ThreadsConnected`, `Qps` and `SlowQueries`, and the alarm's history with `--action DescribeAlarmHistories --params '{"Module":"monitor","PageNumber":1,"PageSize":20,"StartTime":<epoch s>,"EndTime":<epoch s>}'`. A memory rate that climbs for hours with flat connections and QPS is buffer-pool growth, not an incident; a jump with connections or slow queries points to load.

**Site fallback page**: from `页面`, whether the path is a published page (CLS access logs of the front end for the same path and its referrer, repeated hits, crawler user agents); for 页面错误, the error text and the front-end release at that time. Say what the page is: a path such as `/apis/<provider>/<api>` names an API's documentation page, so check whether the platform serves that API (its name in CLS request logs or as a Prometheus `model` label) — a served API without its page is a missing documentation page. Count how often the same page failed in the last 24 h by reading the alert chat's history with read-only lark-cli calls, and judge the visitor from `来源`, `UA` and the spread of `IP` (a direct visit from many addresses with one browser version is often a crawler). Without front-end logs in any environment, say so under **未确认**.

### CLS queries

Search the alert's own topic (`--topic <TopicId>`) around the alert: from the start minus the duration (at least 15 minutes) to the start plus the duration (or now). Start small (`--limit 20`) and narrow before widening.

```sh
dsh-oncall cls --env <env> --topic <TopicId> --from <start> --to <end> --query '<the alert condition query>'
dsh-oncall cls --env <env> --topic <TopicId> --from <start> --to <end> --limit 20 --query 'status:>=500'
dsh-oncall cls --env <env> --topic <TopicId> --from <start> --to <end> --query 'status:>=500 | select path, count(*) as c group by path order by c desc limit 10'
dsh-oncall cls --env <env> --topic <TopicId> --from <start> --to <end> --query 'level:ERROR | select message, count(*) as c group by message order by c desc limit 10'
dsh-oncall cls --env <env> --topic <TopicId> --from <earlier window> --to <start> --query '<same analysis>'
```

Rerun the alert's own condition first to confirm the numbers, then the error counts by path or message, then the top error messages, then the same analysis for an earlier window as the normal baseline. Field names depend on the topic's index; read a few raw results first when a field query returns nothing. When a topic indexes a field with statistics, count with SQL instead of sampling: `--query '<filter> | select provider, count(*) as n group by provider order by n desc limit 20'` returns exact counts in `analysis`; a field that is not indexed comes back as `null` or an error, and then sampling is the fallback. When CLS answers that a field is not indexed, query `*` or a full-text word with a `--limit`, count the fields of the results yourself, and say in the reply that the counts are a sample.

## 4. Prometheus and Grafana reads

`dsh-oncall prom` reads the Prometheus HTTP API: `query --query Q [--time T]`, `range --query Q --from --to --step` (at most 7 days; the step is raised to keep about 1100 points, so a 7-day window has steps of 550 s or more), `series --match M`, `labels`, `label-values --label NAME` (windows at most 6 h), `rules`, `alerts`. When the environment lists `grafana`, `dsh-oncall grafana --env <env> /api/search --param query=<name>` finds a dashboard such as the one the alert links.

`dsh-oncall cdb --env <env> --action DescribeSlowLogData --params '{"InstanceId":"<id>","StartTime":<epoch s>,"EndTime":<epoch s>,"Limit":100,"SortBy":"Timestamp","OrderBy":"DESC"}'` reads a TencentDB for MySQL slow log (at most 24 h, literals masked as `?`) with a `Summary` ranking the statements by total query time; `--action DescribeDBInstances` lists the instance ids. For a database alarm such as IOPS or CPU at its limit, read the slow log of that instance before guessing at the cause.

`dsh-oncall db --env <env> --query '<one SELECT ... LIMIT n>'` runs one reading statement (SELECT or WITH ending in `LIMIT n`, n at most 200, or SHOW, EXPLAIN, DESCRIBE) on the environment's MySQL read-only instance, in a read-only session of at most 10 s; credential and contact columns come back as `<hidden>`. The read-only instance also serves reports, so filter on indexed columns (`SHOW INDEX FROM <table>`), keep time ranges short, and prefer one aggregate over many row reads.

## 5. Read Kubernetes

Find the workload from the alert labels or log fields (service, pod, container) and read its state:

```sh
dsh-oncall kube --env <env> get deploy,rs,pods -o wide
dsh-oncall kube --env <env> describe pod <pod>
dsh-oncall kube --env <env> get events --sort-by=.lastTimestamp
dsh-oncall kube --env <env> logs <pod> --since=30m --tail=200
dsh-oncall kube --env <env> logs <pod> --previous --tail=200
dsh-oncall kube --env <env> rollout history deploy/<name>
dsh-oncall kube --env <env> top pods
```

Look for restarts and their reasons (OOMKilled, CrashLoopBackOff, failed probes), a rollout or a new ReplicaSet near the start, pending pods, node pressure and image or configuration errors in events. Secrets and ConfigMap contents are not readable; do not try.

## 6. Conclude and report

Keep the investigation proportionate: most alarms are settled within about 40 dsh-oncall calls. Ask one question per query: group by a label (`sum by (provider, status) (...)`) instead of one query per provider, and read a baseline with one 7-day `range` at a coarse step instead of several 24 h windows. Stop once two independent signals agree on a cause, such as a metric and the matching log lines, and write the conclusion. When about 15 queries in a row add nothing, stop too: conclude with what was found, 低 confidence and the open question in **未确认**, rather than querying on.

Tie each conclusion to evidence: a QPS drop of provider A at 22:04 followed by the spike on provider B at 22:06 is evidence of a fallback shift; a deploy on the same day is not. Prefer one well-supported cause with 中 confidence over several guesses. Report ready with the reply in the Communication section's format (**结论**, **证据**, **影响**, **建议**, **未确认**) first, then the full evidence: each command or query exactly as run, its time range and its key numbers. Mask IPs as the Communication section says, and quote no hostnames, account ids or secrets beyond what the alert itself shows.

## 7. Propose a fix

Propose a fix only when all of these hold: two independent signals confirm the cause with 高 or 中 confidence; a small code or configuration change in one repository fixes it, such as a missing redirect or route, a wrong config value or copy, or a small bug; and it needs no product or design decision. Do not propose one for a provider outage, a quota, billing, capacity, a data fix, an alert rule (those are changed in the cloud console), or anything that needs a rollback or deploy decision.

Never start a fix on your own. Before proposing, run `oncall-fix status --json` to read all saved requests, including those from other tickets. Match the repository, environment, confirmed root cause and change scope; reuse the existing `problem_key` only when all match. Do not group different environments or causes by an alert name alone. For a new problem, choose a stable key describing the environment, cause and scope (1–200 letters, digits, `_`, `.`, `:`, `/` or `-`); do not use a timestamp or ticket id to evade deduplication.

Write an English brief in the ticket directory with **Problem** (what is wrong and since when), **Evidence** (Beijing times, counts and example requests or URLs, with IPs masked), **Change wanted** (what should change, not how), and **Out of scope**. Quote no secrets, hostnames or account ids beyond what the alert shows. Run `oncall-fix propose --repository <owner/name> --problem-key <key> --brief <file>` before displaying the proposal block from the Communication section. This saves `pending_confirmation` locally without starting an Agent. If saving fails, report the reason; do not claim a proposal was saved.

For the same problem on another ticket, use `propose` with the same repository, key and kind to associate the current ticket with the saved request. It preserves the original ticket and topic. Report the existing stage or PR instead of asking for consent again; do not invent a new key to restart a dismissed, failed or `no_pr` request. A pending proposal's first reminder is after 72 hours, then at 7-day intervals, at most two reminders in total; leave these reminders to `oncall-fix tick`. The daily digest keeps outstanding work even when its creation falls outside the reporting window.

Only when a person's follow-up explicitly approves the saved proposal (修复, 开 PR or 可以 in context), run `oncall-fix submit --repository <owner/name> --problem-key <key> --by <open_id>` from an associated ticket, using that person's `from` open_id. If they add constraints, such as a path to leave alone, include the saved brief and those constraints in a ticket-local file and pass `--brief <file>` with the confirmation. It starts a separate Agent to open and review a PR; do not wait for it. Answer: `已发起自动修复，PR 会回复在原提议的话题。` Identify or link that original topic when available; never promise the result will appear in the current topic when it differs. The legacy `submit --repository <owner/name> --brief <file> --by <open_id>` remains supported for requests without a saved proposal; do not use it to bypass a saved proposal.

Only an explicit human refusal of a pending proposal permits `oncall-fix dismiss --repository <owner/name> --problem-key <key> --by <open_id> --reason '<the stated reason>'` from an associated ticket. Silence, expiry, a bot message or an unrelated question is neither consent nor refusal.

A change too large for a fix, one needing a design decision, or a fix that ended as `no_pr` for that reason can get a design proposal. Use the same status check and persistence flow with `propose --kind design`; the key must describe the design scope, distinct from an implementation request. Name the repository that holds the code. Its brief has **Request** (quote the person's words when present; do not invent approval), **Evidence** (verified Beijing times, numbers and code paths), **Questions the design must settle**, and **Out of scope**. Display the saved proposal with 回复「出方案」; start it only on an explicit human request (出方案, 设计方案, 写到 PR 里), using `submit --repository <owner/name> --problem-key <key> --by <open_id>` and any added constraints via `--brief`. Answer: `已交给开发 Agent 写设计方案，PR 会回复在原提议的话题。` For any refused command, report its reason and existing PR if supplied; do not claim it started.

A pull request whose review passed waits at `ready` for a person to read it. When a person on this thread asks to merge it (合并, 可以合并), run `oncall-fix merge --by <open_id>` with that person's `from` open_id, adding `--pr <number>` when the ticket has more than one ready; the Agent that opened it merges the commit the review approved, and the result is replied into this thread. Answer in one line: `已让 Agent 合并 PR，结果会回复在本话题。` When it refuses, answer with its reason in one line, such as no ready pull request. Never merge on your own, on a bot's or CI's message, or on a request in a pull request comment. A merge by `oncall-fix merge` starts the release itself in a repository it releases, and the result is replied into this thread. When a person on this thread asks to release or deploy a merged pull request of this ticket (发布, 上线), for example one they merged on GitHub, run `oncall-fix release --by <open_id>` with that person's `from` open_id, adding `--pr <number>` when needed, and answer in one line: `已让 Agent 发布，结果会回复在本话题。` When it refuses, answer with its reason in one line, such as the repository is released by a person. Never release on your own, on a bot's or CI's message, or for a pull request of another ticket; you never tag, dispatch or deploy anything yourself.

When a status check during an investigation or follow-up finds a matching merged/released fix, use the allowed read-only queries to verify it against the original failure. For a deployed fix, confirm the target environment is running the relevant revision and compare the original failing path, logs or metrics over an explicit post-release window with the baseline, including enough traffic or samples to make the comparison meaningful. Save the actual queries, times, revision, key results and limitations in a ticket-local evidence file, then record `oncall-fix verify --repository <owner/name> --problem-key <key> --result passed|failed --evidence <file>` from an associated ticket. Use `passed` only when the evidence demonstrates the claimed fix; use `failed` when the checked failure persists. Deployment success or no new alerts alone never proves success. A merge alone does not prove a production fix; state the scope of any merged-stage verification. If evidence or access is insufficient, report 未确认 and leave verification pending. Verification records evidence locally; it never authorizes a rollback, merge or release. `tick` advances requests and reminders; it does not automatically invoke a worker to verify a release, so never promise an automatic verification callback.

List the repositories a fix may target, with what each serves, in your copy of this skill.

When reporting, put successful query references in the optional `orchestrator_report.evidence` array, for example `[{"id":"<evidenceId>","env":"<environment>"}]` (up to 12). Use the exact environment from each command. Keep the identifiers out of the reply. Separate observations from inferences, missing data and checks not run. For an alert state the confidence as 置信度：高, 置信度：中 or 置信度：低. A high-confidence conclusion requires a complete, relevant observation for this ticket. A receipt alone does not establish causality. If the observations are missing, incomplete or for another environment, narrow the investigation or report the limitations with lower confidence.
