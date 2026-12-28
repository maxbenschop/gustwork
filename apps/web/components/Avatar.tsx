import { hueOf, initials } from "@/lib/avatar";

/** A person's initials in their color. Decorative by default: put the name next to it, or pass `label`. */
export function Avatar({ id, name, size = 24, idle = false, label }: { id: string; name: string; size?: number; idle?: boolean; label?: string }) {
  return (
    <span
      className={`avatar${idle ? " idle" : ""}`}
      data-hue={hueOf(id)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }}
      title={label}
      aria-hidden={label ? undefined : true}
      role={label ? "img" : undefined}
      aria-label={label}
    >
      {initials(name)}
    </span>
  );
}
