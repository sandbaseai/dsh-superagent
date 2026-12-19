# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account**, unless the deployment takes work only from Feishu. The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |
| `trustedHosts` | no | Host authorities (`host` or `host:port`) a reverse proxy forwards, which the management API accepts besides the loopback listener. Set DSH web's `publicUrl` and the `connection` entry's `trustedHosts` to the same host. The management API has no authentication of its own, so the proxy must authenticate every request |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. To run without GitHub, leave both the repository and the CLI empty; setup then skips GitHub. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.
5. **Scheduled jobs.** Optional: shell commands the service runs on cron schedules, such as digests posted to a chat. Each job has a five-field cron expression in an IANA time zone (`5 12-21/3 * * *` in `Asia/Shanghai` is 12:05, 15:05, 18:05 and 21:05 Beijing time), a command run with `/bin/sh -c` in the service user's home directory without credential-shaped environment variables, and a timeout. The **Schedule** tab shows each job's next run and its last 20 runs with the ends of their output, and runs a job by hand. A minute missed while the service restarted runs once if it is at most 15 minutes old; while processing is paused, scheduled minutes are skipped. A failed run is reported under the `schedules` health entry until the job next succeeds, or the service restarts. A check that must work while the service is down, such as the hourly check above, stays outside it.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; `masterId`; and `masterRotation`, `null` or the latest replacement of the main Session whose context no longer fit the model, with `from`, `to`, `at`, `failures` and `since` |
| `GET settings` | `blocks`: `policy`, `eval`, `executor` and `schedules`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone`, `channelIgnored` or `tooLong` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |
| `GET memory`, `POST memory`, `PUT memory/<id>`, `DELETE memory/<id>` | Lists the memory notes: `domains`, `kinds`, `limits`, and `notes`, each with `id`, `scope`, `kind`, `text`, `tickets`, `by` (`agent` or `person`), `session`, `createdAt`, `updatedAt`, `confirmedAt`, `pinned`, `active` and `expiresAt`. Or writes one as a person, from `scope`, `kind`, `text`, `tickets` (full ids or unique prefixes of at least 8 characters) and `pinned`; or deletes one. A refused write answers 400 with why, such as a full scope |
| `GET schedules`, `POST schedules/<job id>/run` | Lists the scheduled jobs: `paused`, and `jobs`, each with its settings, `running`, `next`, its next minute or `null`, and `runs`, its last 20, newest first, each with `reason` (`schedule` or `manual`), `slot`, `startedAt`, `endedAt`, `outcome` (`running`, `succeeded`, `failed`, `timedOut`, `interrupted` or `skipped`, with `skipped` `paused` or `running`), `exitCode`, and the ends of `stdout` and `stderr`. Or starts a run of a job now: `started: true`; refused while it runs |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |
| `schedules` | Scheduled jobs whose last run since the service started failed or timed out |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, `otherChats` as `"none"` or `"mentions"`, and `repeatNoticeMinutes` (default 0, off) with `repeatWindowHours` (default 6): a firing alarm that a ticket on its alert Thread last finished analysing within the window gets a reply with that conclusion and a link to the analysis, at most once per that many minutes on the Thread. Every such repeat also gets a ✅ (`DONE`) reaction, so a card the interval leaves unanswered still shows it was handled. `sameRuleHours` (default 0, off) lists, in a firing alarm's Eval, the tickets its alert rule started on any object within that many hours as `same_rule_tickets`, which an enabled rule may attach the alarm to.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds`, `model`, and `nearbyMinutes` (default 30): how far back a candidate's `nearby_tickets` reach.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.
- `schedules`: `{"jobs": [{"id": "brief", "name": "…", "enabled": true, "cron": "5 12-21/3 * * *", "timeZone": "Asia/Shanghai", "command": "…", "timeoutMinutes": 30}]}`, at most 20 jobs with distinct ids of lowercase letters, digits and `-`; a job's runs are kept under its id. Only the panel and this API save it, not the main Session's tools.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

When the GitHub Source names neither a repository nor a CLI, setup skips GitHub: the worker git configuration has no github.com credential helper, the `gh` shim fails, blocked commands name no account, and the GitHub Source reports `The GitHub Source names no repository or agent CLI; GitHub is off`. Setup still checks that git reads only the worker git configuration.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Feishu-only on-call deployment

[examples/feishu-cls-oncall](../examples/feishu-cls-oncall/) is a configuration kit for a deployment without GitHub that investigates Tencent Cloud CLS alerts posted to Feishu chats, read-only, and replies once in each alert's thread. It holds a profile patch with an Anthropic-compatible model route, the settings blocks, prompt sections and overrides, and a skill; `scripts/oncall-apply` saves them through the Management API, and `scripts/dsh-oncall` gives workers read-only CLS, Cloud Monitor, Prometheus, kubectl and Grafana access. Its setup guide, `README.zh-CN.md` in that directory, is in Chinese.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

`scripts/dsh-superagent-deploy` does the steps below for a git checkout, and rolls back when the new build fails or the restarted service is not healthy:

```sh
scripts/dsh-superagent-deploy --state-dir <stateDir> --profile superagent --url http://127.0.0.1:3082 [--dry-run] [<commit>]
```

It refuses when `pnpm`, `dsh` or `tmux` is not on `PATH` (a non-login `ssh host command` often lacks `~/.local/bin`; without this check the restart and its rollback would both fail and leave the service stopped), a checkout with uncommitted changes, an untracked file where the target adds a tracked one, and a commit that is not on `--branch` (default `origin/main`), and deploys that branch's tip when no commit is given. It first builds the target in a temporary git worktree while the service keeps running, so a failed build never touches the running checkout or stops the service. It then stops the service, backs up the database, which takes no writes while stopped (the newest ten backups are kept in `<stateDir>/../backups`), checks out and builds the target in place, starts it, and requires `status` exit 0. The service is down from the stop until the start; the Feishu history recovery reads the messages of that time again. On failure it checks out, rebuilds and starts the previous commit. It restores the database only when the failed version changed its schema, which the previous version would refuse; otherwise it keeps the database, so the receipts of messages the failed version sent stay and nothing is sent twice. A service that does not stop is started again unchanged. Each run appends one line to `~/deploy.log`. It exits 0 when deployed or already current, 1 when it failed and the previous version runs, 2 when it refused before changing anything, and 3 when the rollback failed too.

By hand:

1. Wait until no Executor is in the middle of a turn.
2. Run `scripts/dsh-superagent stop`, then back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent start` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | An agent CLI is set without a repository: set the repository, `owner/name`, on the GitHub card, or clear the CLI to run without GitHub |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `reply` reports `IM message has … words; maximum is 100` | A Feishu message over the limit was queued by an earlier version that did not check notices; the current version drops it as `tooLong` when it starts, listed under the Source's dropped messages |
| `models`: `…: its last N context compactions failed (rate limit or credits)`, often with `evals` reporting `Not assessed: the main Session cannot take a step` | The model refuses the Session's compactions. For the main Session, dsh-superagent then steers one inferred candidate in 15 minutes and records the others unavailable without assessing them, so its context does not outgrow the model; explicit requests still reach it. Restore the model's access: the next compaction that succeeds lets every candidate through again. Those recorded meanwhile are not assessed later |
| `models`: `…: its last N context compactions failed (context overflow)`, often with `evals` reporting `Assessment timed out` | The Session's context no longer fits the model, so no compaction can succeed and a restart does not help. For the main Session, dsh-superagent replaces it by itself: it writes a new id, `<base>-r<UTC minute>`, to the `master-id` row of its `kv` table and restarts, and `GET state` shows the replacement under `masterRotation`; the old Session stays readable. It does not replace it again within 6 hours; then fix it by hand: stop the service, back up `orchestrator.sqlite`, set the `master-id` row to a new JSON string id, and start. Setting the old id back and restarting undoes either |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |

## Offline alert screening comparison

Run the snapshot on the machine holding the orchestrator database. Use a private output directory outside the checkout. The default prints aggregate counts only. `--histories` adds per-thread relative times, decision categories, recovery flags and worker intervals. Keep those files private even though the export omits identifiers and message content. The database connection is read-only. The time window covers the past 14 days by default, in UTC.

```sh
umask 077
python3 scripts/oncall-snapshot /path/to/orchestrator.sqlite --days 14 --histories > /private/path/window.json
node --experimental-strip-types scripts/oncall-replay.mjs /private/path/window.json 6 3
```

The replay separates baseline disagreements (`differences`) from changes on events that matched the historical screen (`changedWithHistoryMatch`). Its `review` queue selects up to four distinct threads per category, without reusing a thread across categories. These examples cover reconstruction mismatches, unavailable firing and recovery events, changed and unchanged decisions. Group and event numbers refer only to that snapshot. This targeted sample has no verified incident labels and cannot measure diagnostic accuracy.

The two numbers are the original and proposed repeat windows in hours (0 disables suppression of recently analysed alerts). The runner calls the same Feishu screening function twice with frozen inputs. It has no delivery, model, shell or live data adapter. `changed` identifies the group and event index in this snapshot. `assess` means the alert would pass this one screen. It does not predict ticket creation. `unavailable` counts how those historical events screen under the baseline.

Treat the comparison as an estimate. The snapshot approximates each period on a reopened ticket from assignment boundaries and recorded trigger inputs; prior subscriptions, decision-time delays and policy changes may not be recoverable. `historicalDifferences` counts baseline mismatches excluding unavailable decisions. Check those differences before changing a policy. Neither a thread nor a timeout equals one missed incident. First stored report latency measures the earliest surviving assignment report from ticket creation, not delivery to the chat. Final closure includes reopenings. A completed ticket does not prove a correct diagnosis.

For a 14-day snapshot, use `python3 scripts/oncall-traces /path/to/orchestrator.sqlite /path/to/sessions --end <snapshot-end>` on the same host with zstd installed. Redirect output to a private file. This reads the stored worker sessions for tickets created in that interval, including later turns if the ticket was resumed. It excludes subagents and the router. Each trace has independent query and response numbers in order of first appearance. Steps are [tool family, query number, response number, error flag, turn]. Only direct bash calls starting with dsh-oncall and a recognized query command are paired. Token totals are reported usage, not billed costs. A repeated query may be a valid refresh. The absence of exact repeats cannot rule out unproductive variations.

### Check context pressure and retained requests

Run `python3 -I scripts/oncall-traces /path/to/orchestrator.sqlite /path/to/sessions --context --end <snapshot-end>` on the source host. The output contains aggregate counters only. Check `expected`, `read`, `active`, `missingOrAmbiguous` and `unreadable` before interpreting them. Absent counters mean zero recorded observations. The worker cohort includes earlier tickets still open at the start. The router cohort includes the current main ID, its latest recorded rotation and matching historical rotation names. Subagents are excluded. Only events timestamped within the 14-day window contribute to usage. Untimed entries are counted separately.

- Input and output tokens are reported usage. Tool content bytes measure compact JSON encoded as UTF-8. These measures cannot establish billed cost.
- A stall starts on the third consecutive failed compaction in the same Session. A later successful compaction in that Session counts as recovery. Replacing a Session starts a separate series. Matches for overflow and rate limits are based on error text.
- The peak counts delivered candidate cards between uninterrupted assistant messages, including the initial and final intervals. It cannot measure inbox depth. Timeout counts use distinct alert trigger IDs from the current decision records, joined to the primary and batched triggers of delivered cards. A match during a stall does not establish causality.

### Link pre-report observations to alerts

Run both scripts from the same checkout on the host holding the logs. Use the previous snapshot's exact UTC endpoint to retain its window. Omit `--fixes` when there is no local fix ledger.

```sh
umask 077
python3 scripts/oncall-snapshot /path/to/orchestrator.sqlite --end <snapshot-end> --histories --sessions /path/to/sessions --fixes /path/to/oncall-fix.json > /private/path/joined.json
node --experimental-strip-types scripts/oncall-replay.mjs /private/path/joined.json 6 3
```

In this mode each case has zero-based [group, event] references for alert triggers in the original batch and separate later inputs. Context-only subscriptions are excluded. Worker traces start at ticket creation and stop at the earliest of the first report tool call (including an attempted progress report), the first surviving report timestamp and the window end. Untimed events are excluded. Session files and the optional fix ledger are read separately from SQLite. Keep the exact joined file for comparisons, since later ticket updates can change reconstruction even for a fixed window.

The investigation queue selects up to 20 reported alert tickets with paired queries and no shared recorded threads among selected tickets. Sampling favors human follow-ups, linked fixes, multiple tool families, sparse evidence and single-tool cases. A follow-up can be a question. Verification categories describe the ledger at export time and may postdate the incident. Keep these fields out of model inputs. No field certifies a root cause. Missing sessions are null, and unknown responses include transformed shell output. Nonempty results describe payload shape only. An aggregate can count zero matching events. Use the queue for human review before scoring, and review shared incidents across threads before assigning a holdout.

### Audit the frozen tool results and compare decisions

```sh
python3 scripts/oncall-evaluate /private/path/joined.json
python3 scripts/oncall-evaluate /private/path/joined.json --compare /private/path/labels.json /private/path/before.json /private/path/after.json > /private/path/comparison.json
```

Use a joined snapshot that includes `trace.elapsedMs`. The first command replays each recorded lookup and checks the response ordinal and category. It prints counts and the SHA-256 of the exact snapshot bytes. The second command scores **previously recorded** decisions. It runs no model, shell, network client or live adapter. Neither command supplies raw evidence to a model. Keep all files private. Use the same model version, cost unit, input cases, token cap and action cap for both runs. Model and usage fields are supplied by the run recorder and require independent verification.

Use the audit digest for the `snapshot` field in each file. Example reference file using synthetic ordinals only:

```json
{"snapshot":"DIGEST","rows":[{"ticket":0,"source":"human","split":"dev","incident":2,"decision":"escalate","cause":3,"evidence":[["cls",0,1]]}]}
```

A reviewer assigns incident and cause numbers consistently across cases, using a human review (`human`) or an independent incident report (`postmortem`). Keep those judgments separate from run inputs. A ticket number indexes the joined cases from zero. Each evidence triple specifies a tool, ticket-local query number and recorded response number. Only populated or aggregate responses qualify for a reference, and their relevance still needs human review. An unknown cause is null and excluded from the known-cause denominator. An empty evidence array is allowed for unknown causes. A shared incident or recorded thread cannot span dev and holdout sets.

Each decision file uses this format:

```json
{"snapshot":"DIGEST","model":"example-v1","budget":{"actions":5,"tokens":500},"rows":[{"ticket":0,"cluster":7,"decision":"escalate","cause":3,"actions":[{"tool":"cls","query":0},{"tool":"cls","query":0}],"citations":[1],"tokens":340,"elapsedMs":4500,"costMicros":120}]}
```

Use investigate, ignore or escalate. Predicted cluster numbers are local to the run. Pairwise false and missed merges are counted within each split. Citations index actions from zero. Repeated queries consume their recorded results in order and advance the simulated clock to at least the recorded return time. Missing reads return unmatched. Feishu, GitHub, release and write actions use the lower-case names feishu, github, release and write. They always return blocked, even on a valid case. All other unsupported actions are unmatched. Arbitrary action fields are never echoed or executed. Reported elapsed milliseconds and cost in millionths of the chosen currency come from measured runs, separately from the simulated clock. Leave an evaluation pending if these measurements or independent references are unavailable. A correct cause code with unsupported evidence is counted separately under unsupportedClaim. Inspect blocked actions, missed escalations and groupingFailures before considering a rollout.

### Prepare private review batches and draft corrections

For a new benchmark, run the joined snapshot command with a fixed `--end`, `--histories`, `--sessions` and `--review-only`. Keep the same optional fixes input throughout. The review snapshot binds the window, a single SHA-256 of the ordered ticket list and all ordered cases. It omits operational summaries and histories that may change after a ticket reopens. Keep the full snapshot separately for operational analysis. Do not mix full and review-only digests or add pilot targets to a review snapshot.

Use `--link-days 14` on both review and pilot exports to look back another 14 days for historical links. The optional range is 1–90 days. A ticket created within the combined interval can link several alert threads through its origin and non-context inputs. Only the component ordinal and lookback start are added to the current cases and snapshot. The selected tickets and order stay fixed. Any component touching development in the 100-case selection goes to development, including in its initial 20-case worksheet. Inspect remaining holdout coverage before recording runs. Older links outside the interval, missing records and separate threads for the same incident still need independent review.

When creating a source-host index later, repeat the same export including the same lookback with `--expect-review DIGEST --review-index /private/path/tickets.json`. Copy DIGEST from the frozen review worksheet. A mismatch stops the export before file creation. If cases or ticket order have changed, preserve the old batch and start a fresh review. The order digest is private and does not authenticate a reviewer.

After completing 20 cases, open a blank 100-case worksheet generated from exactly the same snapshot and import the first 20 exported labels. The worksheet checks ticket order, splits, evidence and field formats before applying any changes. Save a new 100-case draft for subsequent work. Keep the original 20 labels separately and reconcile changes before acceptance. Drafts only resume their own batch size.

Run `python3 -I scripts/oncall-review /private/path/joined.json /private/path/review.html --batch 20` for an offline Chinese reviewer worksheet. Use 100 for the expanded set. The output must be a new file. It includes ticket ordinals, split assignments, tool response categories and relative times. It omits message content, earlier decisions, sampling reasons and later outcomes. The page does not persist edits automatically. Save a draft before closing and import it into the matching worksheet to resume. Browser downloads may default to a shared directory. Choose a protected location for both drafts and final labels.

Consult independent records before entering decisions or selecting evidence. Do not change incident identifiers to clear a split conflict. Resolve the sampling issue before scoring. Exported labels follow the paired comparison format. The worksheet checks completeness, but cannot verify reviewer identity or the truth of a judgment.

To let authorized reviewers find original tickets, optionally add `--review-index /private/path/tickets.json` to the joined snapshot command **on the source host**. Use a new path under a private directory. This creates a separate owner-only file containing the original ticket IDs in case order. Keep it on that host. Never commit it, attach it to a run or send it to the model. The normal snapshot still omits identifiers. Check that the index and review batch have the same snapshot digest before looking up `tickets[row.ticket]`. Re-exporting later may produce different data. Never map an older batch by position alone.

```sh
umask 077
python3 -I scripts/oncall-evaluate /private/path/joined.json --prepare 20 > /private/path/review20.json
python3 -I scripts/oncall-evaluate /private/path/joined.json --prepare 100 > /private/path/review100.json
python3 -I scripts/oncall-evaluate /private/path/joined.json --suggest > /private/path/candidates.json
```

The first 20 repeat the investigation queue when enough cases exist. Expansion prioritizes errors and retrievable evidence, then adds examples sharing threads for grouping review. Counts describe targeted sampling, not population rates. The review file contains a blank `rows` reference template and a private `review` guide. The latter exposes outcomes and selection criteria, so exclude it from model inputs. The `available` triples only identify possible evidence. A human must check its meaning and relevance. Never infer a diagnosis from a follow-up, fix proposal, empty result or successful query alone.

A component links tickets through any shared original or attached thread, even via unselected tickets. Every fifth new component is reserved for evaluation. Reviewers assign independent incident IDs and verify that no incident crosses sets. A component is not a confirmed incident. If different components turn out to describe one incident across sets, exclude the contaminated benchmark from acceptance and rebuild the split before comparing. Keep unseen cases separate from rule development.

Fill `rows` as described above. Use `--compare LABELS BASELINE CANDIDATE --batch 100` (or 20) to require the complete prepared batch with its original split. Missing labels are rejected. Examine `regressions` for newly missed decisions, evidence, causes, blocked or unmatched actions and grouping errors even if overall totals improve. Check time, cost, absolute failure counts and coverage separately. An empty regression list grants no approval.

The optional `--suggest --corrections /private/path/corrections.json` accepts reviewed corrections in this shape using synthetic case ordinals:

```json
{"snapshot":"DIGEST","rows":[{"ticket":0,"source":"human","rule":"separate_scopes","counterexample":7}]}
```

The available correction codes are `separate_scopes`, `verify_before_claim` and `check_recovery_before_closing`. Both tickets must be development cases from distinct components. Confirm reviewer identity and provenance independently. Candidate cards group examples by tool and rule. A repeated tool error proposes reviewing the query before retrying. Later populated results are counterexamples to blindly stopping, not proof of recovery. A recorded failed verification proposes rechecking the deployed fault path. Missing samples remain inconclusive. Cards are review material only. They do not write memory, grant permissions or change the running policy.

### Replay recorded tools offline

Use a trusted local Docker context backed by a Unix socket and a cached `python:3.14-slim` image. The first command compares two independent runs of all recorded tool calls. The second serves a single zero-based ticket ordinal.

```sh
python3 -I scripts/oncall-replay-lab /private/path/joined.json --context colima
python3 -I scripts/oncall-replay-lab /private/path/joined.json --context colima --ticket 1 --actions 32 --deadline-ms 100000
```

The container runs without host mounts, external networking, capabilities or a writable root. The host sends only tool names, query and response ordinals, observation classes and relative times. After startup, Python audit hooks check for attempts to open files, use sockets or start subprocesses. The batch counts for blocked and unmatched requests come from injected probes.

After the ready record, send one JSON object per line (4096 bytes including newline), such as `{"tool":"db","query":0}`. Each exact match consumes one recorded response in order for that key. The clock advances to the latest consumed time. An observation classified as `unknown` exists but has no usable classification. An `unmatched` action has no available recording. Neither triggers live lookup. Writes return `blocked`. A response beyond the deadline ends the session with `timeout` without revealing the result. Use the same action limit and `budget.deadlineMs` in both comparison runs.

An independent recorder must handle model input, decisions, usage and the action transcript. Never pass the joined snapshot, future observations or reviewer answers to the model. This lab checks tool behavior against recorded categories. It cannot establish model quality or reproduce the original log contents.

### Observe recurrences without changing delivery

Run `scripts/oncall-shadow` independently of DSH. It opens the local orchestrator SQLite database read-only, reads one transaction and prints JSON. There is no model call, write to the orchestrator or outbound message. No observer runs unless invoked. Use a private output directory and keep fingerprints and event references off shared systems.

```sh
umask 077
python3 -I scripts/oncall-shadow /path/to/store.sqlite 2026-01-01T00:00:00.000Z 2026-01-08T00:00:00.000Z --inventory > /private/path/scopes.json
python3 -I scripts/oncall-shadow /path/to/store.sqlite 2026-01-08T00:00:00.000Z 2026-01-15T00:00:00.000Z --target "$target" --changes > /private/path/observation.json
```

Use a prior period to identify a high-volume policy. Confirm its impact and scope independently. The target is the same SHA-256 fingerprint of chat, bot and policy used by the reminder pilot. Keep it fixed through the observation. Inventory is for operator review only. Observation takes one target, with a fixed inclusive UTC start and exclusive end (milliseconds, maximum 31 days). For a prospective watch, repeat with the same start and a later end. Compare successive snapshots by event digest. Do not sum overlapping reports. Daily counts use 24-hour bins from the start. Empty bins alone cannot distinguish an outage from no traffic.

The recorded disposition is the baseline. Decisions after the cutoff or missing decisions count as pending. Each comparison stays on one alert key and its matching primary thread. `returned` counts the first fresh firing suppressed as recently analysed within six hours of a recorded recovery. Ongoing notices are ineligible for that first firing. `quietReturn` would request reassessment only after at least 30 quiet minutes. The alternative `confirmedReturn` waits for the very next notice on that scope to be another suppressed firing within 15 minutes, including an ongoing notice. Previous decisions must predate the new event. Tied timestamps on one scope invalidate the sequence. Lookback includes 6 hours and 15 minutes before the start. The alternatives overlap by episode, so compare their workloads separately.

`nextNotice` describes the next matching notice within 15 minutes of each possible change. It cannot influence selection. `censored` means the window ended too soon, `noNotice` means none was recorded within the interval, and `ambiguous` means the next notice was tied or unrecognized. Missing counters mean zero. The optional `changes` array uses offsets and a hash of the target fingerprint and trigger ID. It omits raw IDs and messages.

Late arrivals and requeued decisions can revise retrospective counts. The observer holds historical ticket behavior fixed. An additional reassessment is neither a new ticket nor proof that a fault was missed. Review original evidence before considering any behavior change. Stopping the observer requires no routing rollback.

### Review impact on a repository executor

Use a trusted checkout of this tool with its development dependencies installed. In the target repository run the script with the merge base and exact PR head, both full local SHA-1 commit IDs. Save the report in a private directory. It contains repository paths.

```sh
node /trusted/scripts/oncall-qa.mjs "$base" "$head" > /private/path/impact.json
node /trusted/scripts/oncall-qa.mjs "$base" "$head" /private/path/review.json > /private/path/results.json
node /trusted/scripts/oncall-qa.mjs --history "$base" 20 > /private/path/history.json
```

The script reads Git objects from both trees without checking out the change or running its code. It follows relative JavaScript and TypeScript imports, including direct stylesheet imports and `.css?raw`, and looks for literal references to top-level scripts. CSS imports inside stylesheets are not followed. Review `paths`, `suggestedTests`, `noMappedTest` and `unscanned` before choosing checks. Mapping is heuristic. Dynamic imports, aliases, runtime configuration, deleted tests and non-JavaScript dependencies require separate review. Literal matches can overestimate impact. Trees with large source files or oversized command output are refused. Do not interpolate report paths into shell commands. Keep the normal CI suite.

Start with `testPlan.first`. It lists every surviving changed test, then adds the test linked to the most remaining changed source paths, breaking ties by `priority`. Each entry lists its additional paths in `newlyMapped`. This is a static dependency match. It makes no claim about runtime coverage. Inspect `testPlan.removed` for deleted checks and keep `testPlan.remaining` for the next batch. Review unmapped and unscanned files separately and retain full CI.

Use `priority` to order dependency matches. It counts earlier first-parent merges that changed both the test and at least one of the current production paths, looking back up to 50 merges before or at the base. Ties use shortest dependency distance, then path. Run changed tests separately even when they have no dependency match. Unavailable history reduces the usefulness of the ranking.

The optional `--history TIP COUNT` mode checks 1–100 first-parent merges ending at the specified full commit ID. It reconstructs each dependency graph from the first parent only. The inputs to ranking are changed source paths outside `tests/`, excluding test files, and strictly earlier merges. Merges without such paths are marked skipped. Deleted tests are excluded. Compare `predictions` with `distanceOnly` against `expected` (modified existing tests) and inspect `missed`. The `firstFive` count measures overlap with the first five prioritized files. New tests appear separately in `added`. Renames are handled as deletion and addition. Co-edits are a proxy for relevance. They do not establish defect detection, false-positive rates or permission to reduce CI coverage.

An independent reviewer should inspect the actual diff at that head, trace affected callers, record reproducible failures and propose regression cases. A different person or process must validate the review evidence. Do not count a request for changes as a confirmed defect or an approval as evidence of zero false positives. The optional local review JSON has these fields.

- `base` and `head` must match the impact report. `author` and `reviewer` are distinct SHA-256 identity fingerprints from the operator.
- `elapsedMs` is measured positive review duration. `costMicros` is a nonnegative integer in millionths of the given three-letter `currency`. Use null for both cost fields when billing is unavailable. `analysisMs` is measured separately for the local scan.
- `findings` is an array of records. Each contains a changed `file`, a unique SHA-256 `evidence` digest of the retained finding and reproduction, and the adjudicated `outcome` of `confirmed`, `falsePositive` or `pending`.

The local report validates consistency only. Verify identity, evidence, timing and billing independently. The script cannot approve, merge, send a review or change a ticket. In the on-call workflow, keep the configured review agent separate from the author. Review timestamps include polling delay. The original branch still requires explicit human authorization for merge.

### Isolate worker cost and error analysis

Keep the export on the trusted operator host. It reads the ticket table in SQLite read-only mode and local zstd worker sessions. The cohort is tickets created in the 14 days ending at the exclusive UTC cutoff. For each worker, accounting stops at the first recorded `orchestrator_report` tool call, including a progress report. Exclude missing, ambiguous, incomplete and unreported sessions from token totals. Unpaired direct reads also exclude that ticket from tool counts. No router, subagent, later work or provider invoice is inferred.

```sh
umask 077
python3 -I scripts/oncall-cost-export /private/store.sqlite /private/sessions --end 2026-01-15T00:00:00.000Z > /private/usage.json
```

Optionally supply `--billing /private/settled.json` from an independently authorized billing export. Use the identical UTC interval, ticket population, worker-only cutoff and one currency. Each included ticket must have one final reconciled amount in millionths. Missing settlements stay null. Never send that ledger to the analyst. Example with fictional data follows.

```json
{"scope":"worker-before-first-report","start":"2026-01-01T00:00:00.000Z","end":"2026-01-15T00:00:00.000Z","currency":"USD","rows":[{"ticket":"example","costMicros":3400}]}
```

Give the cost analyst only the projected file and `scripts/oncall-cost`. Use a separate account with no worker, model, billing or channel credentials and no shared memory. The analyst never needs the ticket index. Ticket numbers are zero-based positions in this projection only. Keep the projection and output private. A local cached image can run the analyst with no network, persistent state or host mounts.

```sh
docker --context colima run --rm --pull=never --network=none --read-only --user=21005:21005 --cap-drop=ALL --security-opt=no-new-privileges --log-driver=none -i python:3.14-slim python3 -I -B -c "$(cat scripts/oncall-cost)" /dev/stdin < /private/usage.json > /private/analysis.json
```

Use a separate cost evaluation file. On an isolated analyst machine run `python3 -I scripts/oncall-cost /private/usage.json --review /private/cost-review.json`. The file must include `domain` equal to `cost`, `snapshot` equal to the projection SHA-256, and `rows`. Each row names a second-week `ticket`, `metric` (inputTokens, outputTokens or costMicros), boolean `anomaly`, `source` (human or settlement), and a unique SHA-256 `evidence` digest of the independent review. Include reviewed negatives and missed cases. Counts cover only reviewed rows. Verify provenance separately. Do not infer accuracy from unreviewed candidates.

The second week is compared with the first. A candidate exceeds both the prior nearest-rank P95 and twice the prior lower median. Each metric needs at least 20 measured tickets and 90% coverage in each week. The report sums only observed values. A token outlier is a prompt to inspect context growth and repeated calls. Pricing fields on messages are counted for coverage only. Only a matched settlement can yield a cost candidate.

Tool comparisons cover matched direct reads. The lower error bound counts explicit errors, including errors in successful shell output. The upper bound also counts partial and unknown responses. The comparison flags at least 30 reads in each week, five observed errors in the second, and a rise of at least three percentage points and 50% relative in the lower bound. When bounds overlap, classification coverage alone could explain the change. Check the affected query patterns and sample quality before drawing conclusions. No automatic spending changes, alerts or operational actions follow.

### Feishu recovery and investigation review

The Source page shows the last successful chat scan, topic windows still behind the current round and retries for configured groups. Each consumer scans up to 32 topics per group and stops starting new topic requests after 25 seconds. An in-flight request can finish later. The legacy history key tracks the earliest uncovered window for rollback. Expect it to lag the chat scan on busy groups. Check that the oldest topic window advances over a full rotation. A pending count alone cannot establish message loss.

Run `python3 -I scripts/oncall-rounds DATABASE SESSIONS` on the operator host. The output covers the last ten ended tickets in descending end time. Each row splits worker input and output tokens by started assignment, with separate unattributed events. Intervals exclude the end. A model answer arriving within 60 seconds after closure is estimated as a tail only if its turn was seen in one assignment and no newer assignment has started. Tail counts are included in totals. Missing usage makes totals unknown. No billing, cache discounts or subagent usage are inferred. Identical direct read commands may include valid refreshes.

For a stronger signal, run `python3 -I scripts/oncall-watchdog --inspect-worker TICKET_DIRECTORY` locally. It looks for repeated fixed-window queries with unchanged results. Keep receipts private. Worker hints default off. To enable hints for supported investigations, set `REPEAT_HINTS=1` in the corresponding operator configuration. Hints do not cancel work. Deploy the matching dsh-oncall and watchdog scripts together and verify a synthetic receipt before requiring high-confidence reports. Confirm that the service uses those copies and the updated alert instructions.

### Review worker context pressure

The opt-in trial Worker preset asks DSH to summarize at 37.5% of the routed model window, retaining recent messages within 12% of the message budget. Output reservations and headroom can trigger earlier compaction. The main Session keeps its separate policy. Summaries can consume tokens and lose detail. Run this first on an isolated profile and compare equivalent workloads before deployment. Standard workers retain DSH defaults. Enable enrollment by exclusively creating an empty owner-only file named `worker-trial-v1` in the service state directory. Only new Feishu alert tickets created after its modification time qualify, for 48 hours. The first worker of each ten receives the trial preset, up to five trial workers. The service records the first 50 eligible ticket IDs in its private KV store to preserve assignment across restarts. Removing the file stops new enrollment. Existing workers keep their original preset. Keep the trial preset registered for those sessions when disabling enrollment. Changing thresholds cannot undo a stored summary.

A later trial assignment can point to the immediately preceding report on the same ticket if it contains a complete receipt or an open check. Newer delivered inputs suppress that pointer. Use the report as historical context. Verify current conditions separately. Older receipts cannot support a new high-confidence claim.

Run `python3 -I scripts/oncall-rounds DATABASE SESSIONS --review-window 262144` on the operator host. Substitute the actual window for a homogeneous model cohort. For mixed models the window is a scenario. The review ranks compaction failures first and then total recorded tokens. It selects two or more threshold crossings, repeat commands, missing usage, prior evidence or unresolved checks. Positions refer to this snapshot only. Counts for prior reports describe review opportunities, not confirmed reuse. Inspect repeated reads for a fixed time range before proposing reuse.

Review the original and candidate on the same frozen inputs. Compare input per completed assignment, summary overhead, failed compactions, supported conclusions and missed follow-ups. Keep changes under review if evidence or outcome quality declines or total cost is unknown. The command changes no rules, memories or tickets. High-input tokens measure exposure and cannot be interpreted as savings.

### Feishu monthly API quota

The live event consumer remains active. The host refreshes chat labels every 30 minutes, scans up to four topics per chat history round every two minutes and rotates two subscribed threads each minute. Pagination, initial thread reads, manual requests and separate CLI processes can add calls. Recovery of quiet threads can take hours.

On Feishu error `99991403` the host pauses bot API calls for 30 minutes. The next request can test recovery. Restarting clears that in-memory timer. Reply effects refused by the monthly limit remain pending for operator review across restarts. They do not block unrelated or newer replies. Review the original conversation and delivery status before any manual follow-up. Restoring quota alone does not release these held messages. Rolling back to a version without this filter resumes automatic retries.

If bot info is quota-limited at startup, the verified bot-only CLI can listen using its app ID. Mentions using only the bot open ID may be missed until the identity lookup succeeds. The last synced member policy stays in effect. Replies that lost their quota diagnostic to a missing CLI during a previous restart are held for review on quota-limited startup.
