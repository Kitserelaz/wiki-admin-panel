# System updates

Use **System updates** to check upstream releases, prepare a tested Git branch, and promote an exact update to the native farm. The existing **Deployments** page operates on the repository's main branch and remains a separate workflow.

## Operator controls

Both schedules default to **Manual only**. Use **Automatic updates** to choose a separate policy for core and extensions.

| Mode | Behavior |
| --- | --- |
| Manual only | An operator starts each check and requests tests. |
| Check only | The worker refreshes the report on schedule. |
| Check and test | Each eligible revision runs in an isolated GitHub Actions workflow. An operator reviews the diff and chooses whether to deploy. |
| Test and deploy | Each passing revision automatically proceeds through the backup and deployment gates. |

Core checks run every six hours beginning when enabled. The worker accepts stable patches on the installed line. It reports newer release lines separately. Extension checks run daily at the configured UTC hour. Scheduled extension builds start only on the selected weekday, within an hour of that check time. A missed window still refreshes the audit. The worker records the schedule in its existing SQLite store and serializes jobs with other deployment and restart operations. It attempts each unchanged automatic plan once per settings revision. Use the history and **Test** controls for deliberate retries.

Scheduled core and extension updates retry temporary failures immediately, then 1, 5 and 15 minutes after each failure. The worker retains the original window and selected revisions. A changed checkout requires another scan and full validation. A current tested candidate can resume at inspection. A policy change or an hour overdue cancels a pending retry. A rejected revision, explicit cancellation or failed integrity check does not authorize another deployment.

The worker checks incomplete workflow dispatches by operation ID. It retries status reads on the same run. The backup service looks up its operation tag before retrying an upload and repeats restore checks on the same snapshot. During publication recovery the worker checks GitHub main, the live checkout and native progress. A confirmed deployment is recorded once. A confirmed rollback with the tested commit still on main can retry activation without another push. An unresolved publication requires operator review after retries run out.

The PHP runtime cache excludes all farm sources. Subdivision verifies the frozen sources, dependencies, checkout, PHP syntax and selected registrations. Integration or skin failures add the affected checks to subdivision after the unchanged farm passes. Only a complete passing suite can publish an automatic candidate. If final validation finds another failure, subdivision resumes on the smaller selection.

Scheduled cycles starting in the same UTC hour share one verified updater backup for production and beta. The worker and controller require the same restore record, no older than 30 minutes. A missing, replaced or expired record stops reuse. Manual releases still require a new backup. The independent backup timer is unchanged.

Scheduled extension updates freeze eligible commits from one scan. The worker first tests the entire selection. It halves rejected groups recursively, then validates the survivors together. Only a revision that fails on its own enters quarantine. When passing groups conflict, earlier entries take priority and conflicting additions are held for this cycle. Maintenance review holds also stay separate from quarantine. Diagnostic runs cannot publish a branch. Only the final passing selection can trigger one verified backup and deployment. Temporary infrastructure failures use the retry schedule.

Open **All** in the extension inventory to pin an installed revision. A pin blocks automatic and manual selection, including a previously tested candidate. Settings changes also invalidate pending scheduled approvals. The full compatibility audit explains unverified, locally maintained, blocked and coordinated entries. Run **Check extensions** here for a new actionable report. This uses the same isolated service as **Audit Extensions** and validates the result against the live commit.

Manual tests use the latest successful check on the same source commit, up to 24 hours old. Test one extension per job. A successful manual retest clears the hold on that exact revision. A successful result links to its diff, workflow and operation log. **Deploy tested commit** expires after 48 hours and requires the same live source and GitHub main. Scheduled deployments use the same checks. A new core or extension deployment supersedes results prepared against the previous commit.

Before deployment the worker starts `cloudwiki-mariadb-backup.service` or reuses the window’s verified backup, requires a fresh verified AWS restore record for production and beta, and rechecks main, the checkout and settings. Native activation checks services, public endpoints and site statistics for the farm's wikis. Database migrations, major dependency changes and non-patch core versions require operator review outside this path. **Test rollback** tests a new inverse commit for the most recent live updater release. It never rolls back database contents. If activation fails, check native progress, the operation log and main before retrying. A recovered farm may be running the previous revision while main is ahead.

## Installation and verification

The native farm needs [the matching farm workflow and controller](https://github.com/Kitserelaz/mediawiki-www/blob/main/docs/SYSTEM-UPDATES.md), the existing extension audit service and the verified offsite MariaDB backup service. The installation-scoped GitHub App needs Actions and Contents read/write for `mediawiki-www`. Keep its credentials root-only. The worker dispatches the fixed workflow on main, verifies the run, parent, commit and plan digest and supplies the token only for trusted repository operations. Neither the panel nor an application build receives that token. GitHub stages the tested candidate on a separate branch using its own job token.

Deploy the agent, worker and panel using the standard deployment commands. Review configuration drift before accepting a new baseline. After the services are healthy, an operator can run these two read-only checks from the production host without enabling a schedule.

```sh
sudo /opt/bun/bun-linux-x64/bun /usr/local/libexec/cloudwiki-deployment-worker.js --check-system-updates
```

After those checks finish, a root operator can use the same command with `--test-eligible-extensions` or `--test-core-patch` in place of `--check-system-updates`. The extension command selects the first eligible revision. Each of these test modes uses the latest report, honors pins and prepares a GitHub review branch. It never deploys the result, even if unattended deployment is enabled.

The command returns the operation IDs. Follow them under **System updates**. If the agent or worker is offline, inspect `cloudwiki-admin-agent.service` and `cloudwiki-deployment-worker.service`. Interrupted deployments are never replayed blindly. Verify the live revision and backup status before resubmitting.

When monitoring a manual test is interrupted, use `--resume-update-test <operation-uuid>` with the same worker command. It only reconnects to the original run for a fresh, matching report and plan. It cannot dispatch again, resume a scheduled deployment or publish to main.

## Local production edits

Checks and review-branch tests can run with unpublished production changes. Tests cover the pinned Git revision. They exclude unpublished edits. The extension scan holds individual extensions when upstream changes overlap known local edits.

For system updates, the native controller compares the tested commit with the live checkout before the AWS backup, before publishing and before fast-forwarding main. It checks both ends of renames, the index, untracked files and ignored paths at risk of replacement. An overlap stops the release. Resolve the conflicting edits and run a fresh check. No extra Git worktree is needed.

The five most recent local edit backups are private under the deployment state directory in `update-edits/`. Each includes a status manifest, the staged patch and a tar archive of local files. Online recovery reverses the tested change while preserving unrelated edits.

Core and extension updates can proceed with added, changed or missing native configuration files. The panel reports these differences and leaves the accepted baseline unchanged. Regular deployments still require a clean checkout and matching configuration.
