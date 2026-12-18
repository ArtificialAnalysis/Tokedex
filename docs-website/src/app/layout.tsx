import type { Metadata } from "next";
import { Inter, Newsreader, JetBrains_Mono } from "next/font/google";
import { ThemeScript } from "@/components/theme-script";
import { LanguageScript } from "@/components/language-script";
import { ViewScript } from "@/components/view-script";
import { SectionScript } from "@/components/section-script";
import { Header } from "@/components/header";
import { Footer } from "@/components/footer";
import { docsVersion, getAllDocMeta } from "@/lib/content";
import { CANONICAL_URL, SITE_DESCRIPTION } from "@/lib/nav";
import "./globals.css";

const sans = Inter({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600"],
  variable: "--font-sans-loaded",
  display: "swap",
});

// Display serif — Newsreader at 500/600 (Victor Serif analog; never 400).
const serif = Newsreader({
  subsets: ["latin"],
  weight: ["500", "600"],
  style: ["normal", "italic"],
  variable: "--font-serif-loaded",
  display: "swap",
});

// AA ships no mono; JetBrains Mono is our OSS branded upgrade over the system stack.
const mono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-mono-loaded",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "Tokedex: an open-source router and token management gateway by Artificial Analysis",
    template: "%s · Tokedex",
  },
  description: SITE_DESCRIPTION,
  metadataBase: new URL(CANONICAL_URL),
  icons: { icon: "/icon.svg" },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const searchIndex = await getAllDocMeta();
  return (
    <html lang="en" className={`${sans.variable} ${serif.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <ThemeScript />
        <LanguageScript />
        <ViewScript />
        <SectionScript />
      </head>
      <body>
        <a href="#main-content" className="skip-link">
          Skip to content
        </a>
        <Header searchIndex={searchIndex} version={docsVersion()} />
        <div id="main-content" tabIndex={-1}>
          {children}
        </div>
        <Footer />
      </body>
    </html>
  );
}
