import { useEffect, useState } from "react";

import { environment } from "../../config/environment";
import { AppIcon } from "../../shared/components/AppIcon";

interface OperatorSessionState {
  readonly authRequired: boolean;
  readonly authenticated: boolean;
  readonly username?: string;
}

export function OperatorSessionButton(): React.JSX.Element | null {
  const [session, setSession] = useState<OperatorSessionState | null>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  useEffect(() => {
    if (environment === "mock" || typeof fetch !== "function") return;
    let isCancelled = false;
    void fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<OperatorSessionState>) : null))
      .then((data) => {
        if (!isCancelled && data && typeof data.authRequired === "boolean") {
          setSession(data);
        }
      })
      .catch(() => {
        // Ignore when running standalone without operator auth backend.
      });
    return () => {
      isCancelled = true;
    };
  }, []);

  if (!session?.authRequired || !session.authenticated) {
    return null;
  }

  async function handleLogout(): Promise<void> {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } catch {
      // Redirect even if network fails so user lands on login screen.
    } finally {
      window.location.assign("/login");
    }
  }

  const label = session.username ? `Đăng xuất (${session.username})` : "Đăng xuất";

  return (
    <button
      type="button"
      onClick={() => void handleLogout()}
      disabled={isLoggingOut}
      aria-label={label}
      title={label}
      className="inline-flex h-11 min-w-11 items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm font-medium text-slate-700 dark:text-slate-300 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50"
    >
      <AppIcon name="logout" className="h-[18px] w-[18px]" />
      <span className="hidden md:inline">{isLoggingOut ? "Đang thoát..." : "Đăng xuất"}</span>
    </button>
  );
}
