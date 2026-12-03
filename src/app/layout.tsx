import type { Metadata, Viewport } from "next";
import { IBM_Plex_Sans } from "next/font/google";
import "./globals.css";
import { ThemeProvider } from "@/components/ThemeProvider";
import { ErrorReporter } from "@/components/ErrorReporter";
import { ServiceWorkerRegistrar } from "@/components/ServiceWorkerRegistrar";
import { TextEditContextMenu } from "@/components/TextEditContextMenu";
import { serviceWorkerInitScript, themeInitScript } from "@/lib/theme";

const plex = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-plex",
  display: "swap",
});

export const metadata: Metadata = {
  title: "ICC Desk",
  description:
    "Staff messaging for International Consulting Center (ICC).",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: "ICC Desk",
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // No maximumScale: people must be able to pinch-zoom (it also blocked
  // zoom in the store apps' webviews). iOS's zoom-on-focus is handled by
  // giving form fields 16px text there instead (globals.css).
  // Draw under the notch/home indicator; safe-area insets pad it back.
  viewportFit: "cover",
  // Android: shrink the layout viewport when the keyboard opens.
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f5f2" },
    { media: "(prefers-color-scheme: dark)", color: "#16181d" },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={plex.variable} suppressHydrationWarning>
      <head>
        {/* Sets .dark before first paint so light mist cannot flash. */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body
        className="font-sans"
        style={{ "--font-sans": "var(--font-plex)" } as React.CSSProperties}
      >
        <script dangerouslySetInnerHTML={{ __html: serviceWorkerInitScript }} />
        <ErrorReporter />
        <ServiceWorkerRegistrar />
        <TextEditContextMenu />
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
