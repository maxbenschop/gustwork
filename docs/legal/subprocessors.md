# Subprocessors (hosted)

> **Draft.** No provider is chosen yet. This list is published with the data
> processing agreement and changed only with the notice the agreement sets.

Services that process customer data for hosted Gustwork. Model providers are
not on this list: each organization brings its own key and contracts with its
provider directly (decision 6, [README](README.md)).

| Purpose | Provider | Location | Data |
| --- | --- | --- | --- |
| Hosting: web app, workers, Postgres, sandboxes | `[to choose]` | EU, `[region]` | Everything an organization stores |
| Backups | `[to choose; same provider?]` | EU, `[region]` | Database backups, encrypted |
| Email (sign-in links, sign-up codes, notifications) | `[to choose]` | `[location]` | Recipient address, message content |
| Billing | `[to choose]` | `[location]` | Organization name, billing contact, seat and sandbox-hour counts |
| Monitoring (if traces or logs leave our hosting) | `[to choose, or none]` | `[location]` | Request metadata; no plan or code content |
| GitHub | GitHub, Inc. | United States | Chosen by the customer: repositories, pull requests and the App installation |

GitHub is listed for clarity: the customer connects its own GitHub account,
and counsel should say whether it belongs here at all.
