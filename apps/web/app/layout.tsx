import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { headers } from "next/headers";
import { ToastProvider } from "@/components/Toast";
import "./globals.css";

// Every page reads live data from Postgres.
export const dynamic = "force-dynamic";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Gustwork", template: "%s | Gustwork" },
  applicationName: "Gustwork",
  description: "Plan with your team, then hand the work to background coding agents.",
};

/** Apple devices get ⌘ and ⌥ on keycaps (components/Kbd.tsx), everything else Ctrl and Alt. */
const APPLE = /Macintosh|Mac OS X|iPhone|iPad|iPod/;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const h = await headers();
  const platform = APPLE.test(h.get("user-agent") ?? "") || /macOS|iOS/i.test(h.get("sec-ch-ua-platform") ?? "") ? "apple" : "other";
  return (
    <html lang="en" className={inter.variable} data-platform={platform}>
      <body>
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}
