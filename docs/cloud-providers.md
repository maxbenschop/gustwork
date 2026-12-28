# Amazon Bedrock, Google Vertex AI and Azure OpenAI

Gustwork calls models through your cloud account directly: no LiteLLM or other
gateway in between. Add one under **Admin → Models → Add provider** (or in
setup) and pick the type.

| Type | Models | Credentials |
| --- | --- | --- |
| Amazon Bedrock (`bedrock`) | Claude, by model id, inference profile id or ARN | The worker's IAM role, or an access key |
| Google Vertex AI (`vertex`) | Claude, or Gemini for reviews only (one family per provider) | The worker's service account, or a service account key |
| Azure OpenAI (`azure_openai`) | Your deployments | The worker's Entra ID identity, or an API key |

Everything the model gateway does for other providers it does for these:
per-run virtual keys, the model lock, budgets, fallbacks, prices, the audit log
(docs/security.md, "Model access"). Agents never learn which cloud is behind
the gateway. Inside the sandbox Claude Code still speaks the Anthropic API and
Codex OpenAI's Responses API, to the gateway, with the run's key. The worker
rewrites each call to the cloud's own API and signs it. **Cloud credentials
never enter a sandbox**, and with the worker's own identity there is no
long-lived key anywhere.

## How credentials are found

**The worker's own identity** (`auth: environment`) stores nothing. The worker
looks where each cloud's SDK looks, in this order:

- AWS: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the worker's
  environment; a web identity token (`AWS_WEB_IDENTITY_TOKEN_FILE` and
  `AWS_ROLE_ARN`, which IRSA on EKS sets); container credentials (ECS task
  roles, EKS Pod Identity); the instance role (IMDSv2).
- Google Cloud: a service account key file named by
  `GOOGLE_APPLICATION_CREDENTIALS`; the metadata server (GKE Workload Identity,
  a VM's or Cloud Run service's account).
- Azure: workload identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`,
  `AZURE_TENANT_ID`, which AKS sets); a service principal
  (`AZURE_CLIENT_SECRET`); a managed identity.

Temporary credentials are refreshed before they expire. Shared config files
(`~/.aws/config`, AWS SSO), Google external-account files and Azure client
certificates are not read.

**Stored credentials** (`auth: key`) are encrypted like every other provider key
and only the worker reads them: an AWS access key id with its secret access
key, a Google service account key (the JSON file), or an Azure OpenAI API key.

On hosted Gustwork only stored credentials are allowed: the worker's identity
there is ours, not yours.

Credentials are only ever sent to the cloud's own addresses
(`*.amazonaws.com`, `*.googleapis.com`, `*.openai.azure.com` and the like). A
provider whose endpoint is anything else is refused when saved and again on
every call.

### On Kubernetes

Give the workers' ServiceAccount the identity in the chart's values:

```yaml
worker:
  serviceAccountAnnotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::123456789012:role/gustwork-worker   # AWS (IRSA)
    # iam.gke.io/gcp-service-account: gustwork@my-project.iam.gserviceaccount.com   # GKE Workload Identity
    # azure.workload.identity/client-id: 00000000-0000-0000-0000-000000000000        # AKS workload identity
  # podLabels: { azure.workload.identity/use: "true" }                              # AKS workload identity
```

The ServiceAccount is `<release>-worker` in the release's namespace; that is
the subject to name in the role's trust policy (AWS), the
`roles/iam.workloadIdentityUser` binding (Google Cloud) or the federated
credential (Azure). Sandboxes run under another ServiceAccount in another
namespace and get none of this; they also cannot reach the metadata service
(docs/security.md, "Sandbox network").

## Amazon Bedrock

- **Region**: the Bedrock endpoint that is called, e.g. `us-east-1`.
- **Models**: exactly as Bedrock names them. A foundation model id
  (`anthropic.claude-…-v1:0`), a cross-region inference profile id
  (`us.anthropic.claude-…-v1:0`), or the ARN of an inference profile, including
  an application inference profile.

Calls go to `InvokeModel` and `InvokeModelWithResponseStream` with the
Anthropic Messages body, so only Anthropic models work. The role or user needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:CountTokens"],
      "Resource": [
        "arn:aws:bedrock:*::foundation-model/anthropic.*",
        "arn:aws:bedrock:*:123456789012:inference-profile/*",
        "arn:aws:bedrock:*:123456789012:application-inference-profile/*"
      ]
    }
  ]
}
```

A cross-region inference profile needs both lines: the profile, and the
foundation model in every region it routes to. Narrow the resources to the
models you registered. The account also needs access to the models
themselves (Bedrock console → Model access). `bedrock:CountTokens` is only used
when an agent asks for a token count; leave it out and those requests fail
while runs still work.

## Google Vertex AI

- **Project ID**: the project that is billed.
- **Location**: where calls go. Google serves each model only in some locations
  ([its list](https://docs.cloud.google.com/gemini/platform/resources/locations)).

  | Location | Address | Claude models |
  | --- | --- | --- |
  | `global` | `aiplatform.googleapis.com` | All from 3.7 on |
  | `eu` or `us`: calls stay in the EU or the US | `aiplatform.eu.rep.googleapis.com`, `aiplatform.us.rep.googleapis.com` | From Opus 4.7, Sonnet 5 and Haiku 5.5 on |
  | One region, such as `us-east5` or `europe-west1` | `us-east5-aiplatform.googleapis.com` | With few exceptions, up to Opus 4.6, Sonnet 4.6 and Haiku 4.5 |

  From Claude 4.5 on, `eu`, `us` and single regions
  [cost 10 percent more](https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#global-multi-region-and-regional-endpoints)
  than `global`.

- **Model family**: Claude, for agents and reviews, or Gemini, for reviews
  only. A provider serves one, because the two are used through different
  APIs; add a second provider for the other.
- **Models**: Claude as Model Garden names it: `claude-sonnet-5-5`, or with a
  version for models before 4.6 (`claude-haiku-4-5@20251001`). Gemini by its id
  (`gemini-2.5-pro`); Gustwork adds the `google/` publisher prefix.

Claude calls go to `rawPredict` / `streamRawPredict` of the Anthropic
publisher; Gemini to Vertex's OpenAI-compatible Chat Completions endpoint.
Vertex AI has no Responses API for Gemini, and Codex speaks nothing else, so
agents can't run on it. Gustwork leaves Gemini out wherever you pick a model
for an agent, skips it as a fallback in an agent's run, and offers it for
reviews. The service account needs `roles/aiplatform.user` on the project, or a
custom role with `aiplatform.endpoints.predict`. Claude models must be enabled
for the project in Model Garden.

## Azure OpenAI

- **Endpoint**: the resource's, e.g. `https://my-resource.openai.azure.com`.
- **Models**: your **deployment names**, not model names.
- **API version**: empty uses the v1 API (`/openai/v1/…`), which needs none.
  With a version (`2025-04-01-preview`) calls go to the dated API:
  `/openai/responses?api-version=…` for agents,
  `/openai/deployments/<deployment>/chat/completions?api-version=…` for
  reviews. Agents need `2025-03-01-preview` or later, the
  [first version with the Responses API](https://learn.microsoft.com/azure/ai-foundry/openai/api-version-lifecycle).
  The form refuses an older one. A provider that already has one works for
  reviews only until you change it.

With Entra ID, give the worker's identity the **Cognitive Services OpenAI
User** role on the resource. Tokens are requested for
`https://cognitiveservices.azure.com/.default`.

## Prices and Usage

Tokens are read from every response, so **Settings → Usage**, budgets and the
audit log work as for any provider. Cost is estimated with:

1. the prices you set on the provider (**Routing → Prices**), by the model's
   name as registered: `my-gpt: 2/10` for input and output, or
   `my-gpt: 2/10/0.1/2.5` with what cached input and cache writes cost;
2. otherwise the maker's list price for the same model (Claude, GPT and
   Gemini). Gustwork recognises `us.anthropic.claude-sonnet-5-5-…-v1:0` and
   `claude-sonnet-5-5@…` as `claude-sonnet-5-5`. A long prompt counts at the
   model's price for long prompts. From Claude 4.5 and Gemini 3 on, calls to a
   Vertex AI location other than `global`, or to a Bedrock id without
   `global.` in front (AWS GovCloud aside), count the 10 percent that
   [Google](https://cloud.google.com/vertex-ai/generative-ai/pricing) and
   [AWS](https://platform.claude.com/docs/en/about-claude/pricing#cloud-platform-pricing)
   add.

Set prices yourself for application inference profiles and for Azure
deployments with a name of their own (one named after its model, like
`gpt-6.2-sol`, has that model's price), and wherever your cloud bill differs
from list price, such as a negotiated rate. A model with neither price has no
cost: what budgets do with it is in
[access-and-budgets.md](access-and-budgets.md#budgets).

## Fallbacks

A provider can fall back to any other that agents use through the same API: a
Bedrock provider to Anthropic's own API or to Vertex AI's Claude, Azure OpenAI
to OpenAI. Each fallback names its model the way its own provider does.

## Test connection

"Test connection" sends one tiny request to the first model listed: what an
agent sends, to the same endpoint and in the same way as a run's calls. For a
provider agents can't run on it sends what a review sends, and says so. It runs
in the **web app**. With stored credentials that is exact. With the worker's
own identity the web app must have the same identity for the test to pass; when
only the workers have it (the usual setup on Kubernetes), the test says so. Save
the provider and check with a first run instead: a credential problem shows in
the run's error and activity, and in the audit log, with the reason.

`gustwork doctor` and the hourly check behind Admin → System don't sign in to a
cloud. They say so, and they do tell whether a stored secret can be read and
used.

## Configuration as code

```yaml
providers:
  - name: Bedrock
    kind: bedrock
    region: us-east-1                 # auth defaults to environment: the worker's IAM role
    models: ["us.anthropic.claude-sonnet-4-5-20250929-v1:0"]
  - name: Vertex Claude
    kind: vertex
    project: my-project-123
    region: global                    # or eu, us, or one region
    auth: key
    apiKey: { secretRef: vertex-service-account }   # the JSON key file's contents
    models: [claude-sonnet-5-5]
  - name: Vertex Gemini               # for reviews only
    kind: vertex
    protocol: openai
    project: my-project-123
    region: global
    models: [gemini-2.5-pro]
  - name: Azure
    kind: azure_openai
    baseUrl: https://my-resource.openai.azure.com
    apiVersion: "2025-04-01-preview"  # leave out for the v1 API
    auth: key
    apiKey: { secretRef: azure-openai-key }
    models: [gpt-5-prod]
```

For Bedrock with an access key: `auth: key`, `accessKeyId: AKIA…`, and the
secret access key as `apiKey`. `baseUrl` may be set for Bedrock and Vertex too,
for a PrivateLink or regional endpoint; it has to be an address of that cloud.

## Limits

- Bedrock: Anthropic models only. Other model families and the Converse API
  are not translated.
- Vertex AI: Gemini works for reviews, not for agents.
- Beta features: Bedrock and Vertex AI accept fewer Anthropic beta flags than
  Anthropic's API. Gustwork starts Claude Code with its experimental betas off
  for these providers; a custom harness that sends `anthropic-beta` values the
  cloud does not know gets the cloud's 400 back.
- The gateway's `GET /models` answers with the run's own model instead of
  asking the cloud.
