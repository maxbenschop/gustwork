"use client";

import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle, PlugZap, Plus } from "lucide-react";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { CLOUD_KINDS, PROVIDER_KINDS, type ProviderKind, type ProviderSettings } from "@gustwork/core/provider-kinds";
import { testProviderConnection } from "@/app/actions";
import { CloudProviderFields } from "@/components/CloudProviderFields";

type Protocol = "anthropic" | "openai";

export interface ProviderInitial {
  id: string;
  name: string;
  protocol: Protocol;
  kind: ProviderKind;
  settings: ProviderSettings;
  baseUrl: string;
  models: string[];
  /** Whether a key is stored. The key itself never reaches the browser. */
  hasKey: boolean;
}

const COPY: Record<Protocol, { url: string; urlHint: string; key: string; models: string }> = {
  anthropic: { url: "https://api.anthropic.com", urlHint: "Anthropic's API, or a gateway that speaks the Messages API.", key: "sk-ant-…", models: "claude-sonnet-5-5, claude-opus-5-5" },
  openai: { url: "https://api.openai.com/v1", urlHint: "For vLLM, Ollama or LiteLLM use the server URL ending in /v1. Agents need the server's Responses API.", key: "sk-…", models: "gpt-5, llama-3.3-70b" },
};

/** Model names as each cloud writes them: an inference profile or model id, a model's name, a deployment. */
const CLOUD_MODELS: Record<Exclude<ProviderKind, "api">, { placeholder: string; hint: string }> = {
  bedrock: { placeholder: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", hint: "Comma separated: model ids, inference profile ids or their ARNs, exactly as Bedrock names them. The test calls the first one." },
  vertex: { placeholder: "claude-sonnet-5-5", hint: "Comma separated, exactly as Model Garden names them (Claude models before 4.6 with their @version). The test calls the first one." },
  azure_openai: { placeholder: "my-gpt-deployment", hint: "Comma separated deployment names, not model names. The test calls the first one." },
};

const GENERIC = "The test couldn't run. Check your connection and try again.";
const split = (s: string) => s.split(/[\s,]+/).filter(Boolean);

/**
 * The provider form's fields, shared by "Add provider" and "Edit". "Test connection" sends what is
 * typed right now to the server, which calls the first model the way an agent will and asks the
 * provider for its models: with the typed key, or with the stored one when the key field is empty.
 * The stored key is never rendered.
 */
export function ProviderFields({ initial, hosted }: { initial?: ProviderInitial; hosted?: boolean }) {
  const id = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<ProviderKind>(initial?.kind ?? "api");
  // Counts resets: the cloud fields keep their own state and start over when this changes.
  const [round, setRound] = useState(0);
  const [protocol, setProtocol] = useState<Protocol>(initial?.protocol ?? "anthropic");
  const [models, setModels] = useState(initial?.models.join(", ") ?? "");
  const [showKey, setShowKey] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; message: string; models: string[] } | null>(null);
  const [testing, startTest] = useTransition();
  const copy = COPY[protocol];

  // Start from the saved values each time the dialog closes, and after a save changes them.
  const latest = useRef(initial);
  latest.current = initial;
  const reset = () => {
    setKind(latest.current?.kind ?? "api");
    setRound((n) => n + 1);
    setProtocol(latest.current?.protocol ?? "anthropic");
    setModels(latest.current?.models.join(", ") ?? "");
    setShowKey(false);
    setTest(null);
  };
  const saved = JSON.stringify(initial ?? null);
  useEffect(reset, [saved]);
  useEffect(() => {
    const dialog = wrap.current?.closest("dialog");
    dialog?.addEventListener("close", reset);
    return () => dialog?.removeEventListener("close", reset);
  }, []);

  const clearTestMarks = () => wrap.current?.querySelectorAll("[data-test-invalid]").forEach((el) => {
    el.removeAttribute("data-test-invalid");
    el.removeAttribute("aria-invalid");
    el.removeAttribute("aria-errormessage");
  });

  const runTest = () => {
    const form = wrap.current?.closest("form");
    if (!form) return;
    const fd = new FormData(form);
    if (initial) fd.set("providerId", initial.id);
    clearTestMarks();
    startTest(async () => {
      try {
        const r = await testProviderConnection(fd);
        if (r.ok) {
          const found = r.data.models.slice(0, 200);
          setTest({ ok: true, message: r.data.message || `Connected. The provider lists ${found.length ? `${found.length === 1 ? "1 model" : `${found.length} models`}. Add one` : "no models. Type a model's id yourself"} and test again to see whether agents can run on it.`, models: found });
          return;
        }
        setTest({ ok: false, message: r.error, models: [] });
        const el = r.field ? form.querySelector<HTMLElement>(`[name="${CSS.escape(r.field)}"]`) : null;
        if (el) {
          el.setAttribute("aria-invalid", "true");
          el.setAttribute("aria-errormessage", `${id}-test`);
          el.setAttribute("data-test-invalid", "");
          el.focus();
        }
      } catch {
        setTest({ ok: false, message: GENERIC, models: [] });
      }
    });
  };

  const listed = split(models);
  const offered = test?.ok ? test.models.filter((m) => !listed.includes(m)) : [];

  return (
    <div ref={wrap} className="stack" onInput={clearTestMarks}>
      <div className="row" style={{ gap: 12, alignItems: "start", flexWrap: "wrap" }}>
        <label className="field grow">
          Name
          <input name="name" className="input" placeholder="Anthropic" required maxLength={80} defaultValue={initial?.name} autoComplete="off" />
        </label>
        <label className="field">
          Type
          <select
            name="kind"
            className="select"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as ProviderKind);
              setTest(null);
            }}
          >
            {PROVIDER_KINDS.map((k) => (
              <option key={k} value={k}>
                {k === "api" ? "API endpoint" : CLOUD_KINDS[k].label}
              </option>
            ))}
          </select>
        </label>
        {kind === "api" && (
          <label className="field">
            API
            <select
              name="protocol"
              className="select"
              value={protocol}
              onChange={(e) => {
                setProtocol(e.target.value as Protocol);
                setTest(null);
              }}
            >
              <option value="anthropic">Anthropic Messages</option>
              <option value="openai">OpenAI-compatible</option>
            </select>
          </label>
        )}
      </div>
      {kind !== "api" && (
        <CloudProviderFields
          key={`${kind}:${round}`}
          kind={kind}
          hosted={hosted}
          initial={initial?.kind === kind ? { protocol: initial.protocol, baseUrl: initial.baseUrl, settings: initial.settings, hasKey: initial.hasKey } : undefined}
        />
      )}
      {kind === "api" && (
        <>
          <label className="field">
            Base URL
            <input name="baseUrl" type="url" inputMode="url" className="input code" placeholder={copy.url} required defaultValue={initial?.baseUrl} spellCheck={false} autoComplete="off" />
            <span className="hint">{copy.urlHint}</span>
          </label>
          <div className="field">
            <label htmlFor={`${id}-key`}>{initial?.hasKey ? "Replace API key" : "API key"}</label>
            <span className="key-input">
              <input
                id={`${id}-key`}
                name="apiKey"
                type={showKey ? "text" : "password"}
                className="input code"
                autoComplete="new-password"
                data-1p-ignore=""
                data-lpignore="true"
                spellCheck={false}
                autoCapitalize="off"
                placeholder={copy.key}
                aria-describedby={`${id}-key-hint`}
              />
              <button type="button" className="btn btn-ghost btn-icon" aria-label={showKey ? "Hide key" : "Show key"} aria-pressed={showKey} aria-controls={`${id}-key`} onClick={() => setShowKey(!showKey)}>
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </span>
            <span className="hint" id={`${id}-key-hint`}>
              {initial?.hasKey
                ? "A key is stored. Leave this empty to keep it; the stored key can't be viewed. If you change the base URL to another server, enter the key again."
                : initial
                  ? "No key is stored. Leave this empty for local servers without a key."
                  : "Encrypted when saved and can't be viewed again. Leave empty for local servers without a key."}
            </span>
            {initial?.hasKey && (
              <label className="row hint" style={{ gap: 6 }}>
                <input type="checkbox" name="clearKey" /> Remove the stored key (for local servers without one)
              </label>
            )}
          </div>
        </>
      )}
      <label className="field">
        Models
        <input name="models" className="input code" placeholder={kind === "api" ? copy.models : CLOUD_MODELS[kind].placeholder} required value={models} onChange={(e) => setModels(e.target.value)} spellCheck={false} autoComplete="off" />
        <span className="hint">{kind === "api" ? "Comma separated, exactly as the provider names them. The test calls the first one, or lists what the provider offers while this is empty." : CLOUD_MODELS[kind].hint}</span>
      </label>
      <div className="test-conn">
        <button type="button" className="btn btn-md" onClick={runTest} disabled={testing} aria-busy={testing || undefined}>
          {testing ? <LoaderCircle size={14} className="spin" aria-hidden /> : <PlugZap size={14} aria-hidden />} {testing ? "Testing…" : "Test connection"}
        </button>
        <div role="status" aria-live="polite" className="grow" id={`${id}-test`}>
          {test && !testing && (
            <div className="test-result" data-tone={test.ok ? "ok" : "bad"}>
              {test.ok ? <CircleCheck size={15} aria-hidden /> : <CircleAlert size={15} aria-hidden />}
              <span>{test.message}</span>
            </div>
          )}
        </div>
      </div>
      {offered.length > 0 && (
        <div className="field">
          <span className="row between">
            <span>Models the provider offers</span>
            <button type="button" className="btn btn-ghost" onClick={() => setModels([...listed, ...offered].join(", "))}>
              Add all {offered.length}
            </button>
          </span>
          <div className="tags offered">
            {offered.slice(0, 40).map((m) => (
              <button key={m} type="button" className="tag tag-add" onClick={() => setModels([...listed, m].join(", "))} aria-label={`Add ${m}`}>
                <Plus size={11} aria-hidden /> {m}
              </button>
            ))}
            {offered.length > 40 && <span className="faint">and {offered.length - 40} more</span>}
          </div>
        </div>
      )}
    </div>
  );
}
