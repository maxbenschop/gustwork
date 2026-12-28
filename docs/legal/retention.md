# Retention and backup schedule (hosted)

> **Draft.** The "Today" column is what the code does; "Proposed" rows are
> for the owner to decide, and the decided schedule is published in the data
> processing agreement ([README](README.md)).

| Data | Kept | Where it is decided | Today / proposed |
| --- | --- | --- | --- |
| An organization's data (people, plans, sessions, runs, code index, snapshots, settings) | Until the owner deletes the organization, then 7 days, then removed | `DELETION_GRACE_DAYS`, migration `0014`; [operator-console.md](../operator-console.md) | Today |
| Audit log | 365 days; an install can raise it, not lower it | `GUSTWORK_AUDIT_RETENTION_DAYS`; [audit-log.md](../audit-log.md) | Today |
| Sign-up requests (name, work email, organization name, client IP, accepted terms version) | 1 day | `requestSignUp` in `packages/auth/src/signup.ts` | Today |
| Retired addresses (a deleted organization's slug, nothing else) | 365 days | `SLUG_HOLD_DAYS`, migration `0009` | Today |
| GitHub accounts that started a trial (user id, login, start date) | No end: the row outlives the organization | `github_trials`, [hosted.md](../hosted.md) section 2 | Today; **decide** a limit (for example 2 years) with counsel |
| Sandboxes | Destroyed when the run ends; warm pools hold idle ones per organization | [hosted.md](../hosted.md) section 3 | Today |
| Database backups (point-in-time recovery and nightly dumps) | **Not decided** | [backup-and-restore.md](../backup-and-restore.md) | **Proposed:** 7 days of point-in-time recovery and 30 days of nightly dumps, encrypted, in the same region. A deleted organization is then gone from backups 37 days after the owner deletes it. |
| Logs and traces | **Not decided** | [monitoring](../monitoring/README.md) | **Proposed:** 30 days |

Restoring a backup after an organization was deleted must not bring it back:
the restore runbook needs a step that deletes organizations deleted since
the backup was taken. Not built yet.
