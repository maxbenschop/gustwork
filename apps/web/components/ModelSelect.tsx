import Link from "next/link";
import type { ModelOption } from "@/lib/models";

/** `restricted`: models exist, but the workspace's team may use none of them. */
export function ModelSelect({ options, restricted = false, name = "model", label = "Model" }: { options: ModelOption[]; restricted?: boolean; name?: string; label?: string }) {
  if (restricted && options.length === 0) {
    return <span className="hint">This team can't use any models yet. Ask an admin to change the team's access.</span>;
  }
  if (options.length === 0) {
    return (
      <Link href="/admin/models" className="btn">
        Add a model
      </Link>
    );
  }
  return (
    <select name={name} defaultValue={options[0]!.value} aria-label={label} className="select">
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}
