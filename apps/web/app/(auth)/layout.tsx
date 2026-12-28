import { Lockup } from "@/components/Logo";

/** Sign-in and setup: one centred card, no sidebar. */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="auth-shell">
      <div style={{ width: "min(480px, 100%)" }}>
        <div className="auth-brand">
          <Lockup height={24} title="Gustwork" />
        </div>
        {children}
      </div>
    </main>
  );
}
