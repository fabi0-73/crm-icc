"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import {
  applyTheme,
  DEFAULT_THEME,
  isTheme,
  readStoredTheme,
  THEME_STORAGE_KEY,
  type Theme,
} from "@/lib/theme";

type ThemeContextValue = {
  /** The chosen mode: "light" | "dark" | "system". */
  theme: Theme;
  /** Persist + apply a new mode. */
  setTheme: (theme: Theme) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

const THEME_BROADCAST = "icc-theme";

/**
 * Owns the runtime theme: reads the persisted preference on mount, keeps the
 * `.dark` class on <html> in sync, and (in "system" mode) follows live OS
 * changes. Other tabs/windows pick up changes via storage + BroadcastChannel.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(DEFAULT_THEME);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setThemeState(readStoredTheme());
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    applyTheme(theme);

    if (theme !== "system") return;
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme("system");
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [theme, mounted]);

  // Sync when another tab/window changes theme.
  useEffect(() => {
    const applyFromElsewhere = (next: unknown) => {
      if (!isTheme(next)) return;
      setThemeState(next);
      applyTheme(next);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_STORAGE_KEY || e.newValue == null) return;
      applyFromElsewhere(e.newValue);
    };

    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel(THEME_BROADCAST);
      bc.onmessage = (e) => applyFromElsewhere(e.data);
    } catch {
      /* unsupported */
    }

    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      try {
        bc?.close();
      } catch {
        /* ignore */
      }
    };
  }, []);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    applyTheme(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* storage may be unavailable (private mode) — apply still runs */
    }
    try {
      const bc = new BroadcastChannel(THEME_BROADCAST);
      bc.postMessage(next);
      bc.close();
    } catch {
      /* unsupported */
    }
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

/** Read + set the current theme. Must be used within <ThemeProvider>. */
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return ctx;
}
