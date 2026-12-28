"use client";

import { agentProblem, CLOUD_KINDS, type CloudKind, type ProviderAuth, type ProviderProtocol, type ProviderSettings } from "@gustwork/core/provider-kinds";
import { useId, useState } from "react";

export interface CloudInitial {
  protocol?: ProviderProtocol;
  baseUrl?: string;
  settings?: ProviderSettings;
  /** Whether a secret is stored. The secret itself never reaches the browser. */
  hasKey?: boolean;
}

const COPY: Record<CloudKind, { region?: { label: string; placeholder: string; hint: string }; keyLabel: string; keyPlaceholder: string; keyHint: string; identityHint: string }> = {
  bedrock: {
    region: { label: "Region", placeholder: "us-east-1", hint: "The AWS region whose Bedrock endpoint is called." },
    keyLabel: "Secret access key",
    keyPlaceholder: "…",
    keyHint: "Of an IAM user that may invoke the models. Encrypted when saved and can't be viewed again.",
    identityHint: "Nothing is stored: the worker signs calls with the role it runs as (IRSA, EKS Pod Identity, an ECS task role or an instance role).",
  },
  vertex: {
    region: { label: "Location", placeholder: "global", hint: "global has every Claude model, eu and us the newer ones, and one region such as us-east5 mostly the older ones." },
    keyLabel: "Service account key",
    keyPlaceholder: '{"type":"service_account",…}',
    keyHint: "Paste the whole JSON key file. Encrypted when saved and can't be viewed again.",
    identityHint: "Nothing is stored: the worker uses the service account it runs as (GKE Workload Identity, or the VM's).",
  },
  azure_openai: {
    keyLabel: "API key",
    keyPlaceholder: "…",
    keyHint: "A key of the Azure OpenAI resource. Encrypted when saved and can't be viewed again.",
    identityHint: "Nothing is stored: the worker gets Entra ID tokens for the identity it runs as (AKS workload identity or a managed identity).",
  },
};

const KEY_OPTION: Record<CloudKind, string> = { bedrock: "An access key", vertex: "A service account key", azure_openai: "An API key" };

/**
 * The fields of a cloud provider (Amazon Bedrock, Google Vertex AI, Azure OpenAI), for the
 * provider forms. Every field is controlled, so what was typed survives "Test connection"
 * (React resets a form's uncontrolled fields once its action has run). Mount it with a `key`
 * to start over from `initial`.
 *
 * `hosted`: the worker is shared, so its own identity is not offered.
 */
export function CloudProviderFields({ kind, initial, hosted }: { kind: CloudKind; initial?: CloudInitial; hosted?: boolean }) {
  const id = useId();
  const info = CLOUD_KINDS[kind];
  const copy = COPY[kind];
  const s = initial?.settings ?? {};
  const [protocol, setProtocol] = useState<ProviderProtocol>(initial?.protocol && info.protocols.includes(initial.protocol) ? initial.protocol : info.protocols[0]!);
  const [auth, setAuth] = useState<ProviderAuth>(hosted ? "key" : (s.auth ?? "environment"));
  const [region, setRegion] = useState(s.region ?? "");
  const [project, setProject] = useState(s.project ?? "");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [apiVersion, setApiVersion] = useState(s.apiVersion ?? "");
  const [accessKeyId, setAccessKeyId] = useState(s.accessKeyId ?? "");
  const [secret, setSecret] = useState("");
  const stored = !!initial?.hasKey && s.auth === "key";
  const unfit = agentProblem({ kind, protocol, settings: { apiVersion: apiVersion.trim() } });

  return (
    <>
      {info.protocols.length > 1 ? (
        <label className="field">
          Model family
          <select name="protocol" className="select" value={protocol} onChange={(e) => setProtocol(e.target.value as ProviderProtocol)}>
            <option value="anthropic">Claude (agents and reviews)</option>
            <option value="openai">Gemini (reviews only)</option>
          </select>
          <span className="hint">One provider serves one family. Add a second provider for the other.</span>
        </label>
      ) : (
        <input type="hidden" name="protocol" value={protocol} />
      )}
      {kind === "azure_openai" && (
        <div className="row" style={{ gap: 12, alignItems: "start", flexWrap: "wrap" }}>
          <label className="field grow">
            Endpoint
            <input name="baseUrl" type="url" inputMode="url" className="input code" placeholder="https://my-resource.openai.azure.com" required value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} autoComplete="off" />
            <span className="hint">The resource's endpoint, as the Azure portal shows it under Keys and Endpoint.</span>
          </label>
          <label className="field">
            API version
            <input name="apiVersion" className="input code" placeholder="2025-04-01-preview" value={apiVersion} onChange={(e) => setApiVersion(e.target.value)} spellCheck={false} autoComplete="off" />
            <span className="hint">Empty: the v1 API.</span>
          </label>
        </div>
      )}
      {unfit && (
        <p className="warn-note" role="status">
          {unfit.message}
        </p>
      )}
      {copy.region && (
        <div className="row" style={{ gap: 12, alignItems: "start", flexWrap: "wrap" }}>
          {kind === "vertex" && (
            <label className="field grow">
              Project ID
              <input name="project" className="input code" placeholder="my-project-123" required value={project} onChange={(e) => setProject(e.target.value)} spellCheck={false} autoComplete="off" />
              <span className="hint">The Google Cloud project that is billed.</span>
            </label>
          )}
          <label className="field grow">
            {copy.region.label}
            <input name="region" className="input code" placeholder={copy.region.placeholder} required value={region} onChange={(e) => setRegion(e.target.value)} spellCheck={false} autoComplete="off" autoCapitalize="off" />
            <span className="hint">{copy.region.hint}</span>
          </label>
        </div>
      )}
      <label className="field">
        Credentials
        <select name="auth" className="select" value={auth} onChange={(e) => setAuth(e.target.value as ProviderAuth)} aria-describedby={`${id}-auth-hint`}>
          {!hosted && <option value="environment">{info.identity}</option>}
          <option value="key">{KEY_OPTION[kind]}</option>
        </select>
        <span className="hint" id={`${id}-auth-hint`}>
          {auth === "environment" ? copy.identityHint : "Stored encrypted with the provider and used only by the worker. Sandboxes never see it."}
        </span>
      </label>
      {auth === "key" && (
        <>
          {kind === "bedrock" && (
            <label className="field">
              Access key ID
              <input name="accessKeyId" className="input code" placeholder="AKIA…" required value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} spellCheck={false} autoComplete="off" autoCapitalize="off" />
            </label>
          )}
          <label className="field">
            {stored ? `Replace ${copy.keyLabel.toLowerCase()}` : copy.keyLabel}
            <input
              name="apiKey"
              type="password"
              className="input code"
              autoComplete="new-password"
              data-1p-ignore=""
              data-lpignore="true"
              spellCheck={false}
              autoCapitalize="off"
              placeholder={copy.keyPlaceholder}
              required={!stored}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
            <span className="hint">{stored ? "One is stored. Leave this empty to keep it; it can't be viewed." : copy.keyHint}</span>
          </label>
        </>
      )}
    </>
  );
}
