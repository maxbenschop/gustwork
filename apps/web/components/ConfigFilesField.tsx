"use client";

import { Plus, X } from "lucide-react";
import { useRef, useState } from "react";

export interface ConfigFile {
  path: string;
  content: string;
}

/** Starting points for the package managers most teams mirror. `mirror.internal` is a placeholder to replace. */
const PRESETS: { label: string; path: string; content: string }[] = [
  { label: "npm", path: "~/.npmrc", content: "registry=https://mirror.internal/repository/npm/\n" },
  { label: "pip", path: "~/.config/pip/pip.conf", content: "[global]\nindex-url = https://mirror.internal/repository/pypi/simple\n" },
  { label: "Go", path: "~/.config/go/env", content: "GOPROXY=https://mirror.internal/repository/go/\nGOSUMDB=off\n" },
  {
    label: "Maven",
    path: "~/.m2/settings.xml",
    content:
      "<settings>\n  <mirrors>\n    <mirror>\n      <id>internal</id>\n      <mirrorOf>*</mirrorOf>\n      <url>https://mirror.internal/repository/maven/</url>\n    </mirror>\n  </mirrors>\n</settings>\n",
  },
];

/**
 * Editor for an environment's config files. Posts repeated `filePath` and
 * `fileContent` fields, in order; the server action pairs them up.
 */
export function ConfigFilesField({ initial }: { initial: ConfigFile[] }) {
  const nextKey = useRef(initial.length);
  const [rows, setRows] = useState(() => initial.map((f, i) => ({ ...f, key: i })));
  const add = (file: ConfigFile) => setRows((r) => [...r, { ...file, key: nextKey.current++ }]);
  const used = new Set(rows.map((r) => r.path.trim()));
  const presets = PRESETS.filter((p) => !used.has(p.path));

  return (
    <div className="config-files">
      {rows.length === 0 && <p className="muted">No config files. Package managers in this environment use their own defaults.</p>}
      {rows.map((row, i) => (
        <fieldset key={row.key} className="config-file">
          <legend className="sr-only">Config file {i + 1}</legend>
          <div className="row">
            <input
              name="filePath"
              className="input code"
              aria-label="Path in the sandbox"
              placeholder="~/.npmrc"
              defaultValue={row.path}
              onChange={(e) => setRows((r) => r.map((x) => (x.key === row.key ? { ...x, path: e.target.value } : x)))}
              required
              spellCheck={false}
              autoComplete="off"
            />
            <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove ${row.path.trim() || "this file"}`} title="Remove file" onClick={() => setRows((r) => r.filter((x) => x.key !== row.key))}>
              <X size={16} />
            </button>
          </div>
          <textarea name="fileContent" className="textarea code" rows={5} aria-label={`Contents of ${row.path.trim() || "the file"}`} defaultValue={row.content} spellCheck={false} autoComplete="off" />
        </fieldset>
      ))}
      <div className="row config-files-add">
        <button type="button" className="btn btn-md" onClick={() => add({ path: "", content: "" })}>
          <Plus size={14} strokeWidth={2.5} /> Add file
        </button>
        {presets.length > 0 && <span className="muted">or start from</span>}
        {presets.map((p) => (
          <button key={p.path} type="button" className="btn btn-ghost btn-md" title={`Add ${p.path}`} onClick={() => add(p)}>
            {p.label}
          </button>
        ))}
      </div>
      <p className="hint">
        Written into each sandbox before the agent starts. Start paths with <code>~/</code> for the sandbox user&rsquo;s home. Contents are encrypted at rest, but
        the agent can read them: use read-only registry tokens. Add the mirror to this environment&rsquo;s allowed hosts.
      </p>
    </div>
  );
}
