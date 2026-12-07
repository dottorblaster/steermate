import { useEffect, useState } from "react";

type Theme = "auto" | "light" | "dark";

const STORAGE_KEY = "steermate.theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    if (theme === "auto") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = theme;
    }

    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Theme preference is optional.
    }
  }, [theme]);

  const next: Record<Theme, Theme> = { auto: "light", light: "dark", dark: "auto" };
  const label = theme === "auto" ? "Theme: system" : `Theme: ${theme}`;

  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      onClick={() => setTheme(next[theme])}
      aria-label={`${label}. Switch theme`}
      title={label}
    >
      {theme === "auto" ? "◐" : theme === "light" ? "☀" : "☾"}
    </button>
  );
}

function readTheme(): Theme {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" || value === "auto" ? value : "auto";
  } catch {
    return "auto";
  }
}
