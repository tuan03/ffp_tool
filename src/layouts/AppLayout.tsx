import { useEffect, useMemo, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";

import { environment } from "../config/environment";
import { AppIcon } from "../shared/components/AppIcon";
import {
  ACTIVE_STORE_CHANGED_EVENT,
  normalizeActiveStoreId,
  persistActiveStoreId,
  readActiveStoreId,
} from "../shared/active-store";

import { AppSidebar, NAVIGATION_GROUPS } from "./components/AppSidebar";
import { NotificationPermissionBadge } from "./components/NotificationPermissionBadge";
import { NotificationToastContainer } from "./components/NotificationToastContainer";
import { OperatorSessionButton } from "./components/OperatorSessionButton";
import { ThemeToggle } from "./components/ThemeToggle";
import { readSidebarCollapsed, saveSidebarCollapsed } from "./sidebar-preferences";

export function AppLayout(): React.JSX.Element {
  const location = useLocation();
  const [isMobileNavigationOpen, setIsMobileNavigationOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 767px)");
    const handleViewportChange = (): void => { setIsMobileViewport(mediaQuery.matches); setIsMobileNavigationOpen(false); };
    handleViewportChange();
    mediaQuery.addEventListener("change", handleViewportChange);
    return () => mediaQuery.removeEventListener("change", handleViewportChange);
  }, []);
  const queryStoreId = useMemo(
    () => normalizeActiveStoreId(new URLSearchParams(location.search).get("storeId")),
    [location.search],
  );
  const [activeStoreId, setActiveStoreId] = useState(() => {
    if (queryStoreId) return queryStoreId;
    try {
      return typeof window === "undefined" ? "" : readActiveStoreId(window.localStorage);
    } catch {
      return "";
    }
  });

  useEffect(() => {
    if (!queryStoreId) return;
    setActiveStoreId(queryStoreId);
    try {
      persistActiveStoreId(queryStoreId, window.localStorage);
    } catch {
      // Navigation still carries the selected store when storage is unavailable.
    }
  }, [queryStoreId]);

  useEffect(() => {
    function handleStoreChange(event: Event): void {
      if (!(event instanceof CustomEvent) || typeof event.detail !== "string") return;
      setActiveStoreId(normalizeActiveStoreId(event.detail));
    }
    window.addEventListener(ACTIVE_STORE_CHANGED_EVENT, handleStoreChange);
    return () => window.removeEventListener(ACTIVE_STORE_CHANGED_EVENT, handleStoreChange);
  }, []);


  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => {
    try {
      return typeof window !== "undefined" && readSidebarCollapsed(window.localStorage);
    } catch {
      return false;
    }
  });
  const activeDestination = NAVIGATION_GROUPS.flatMap(group => group.destinations)
    .find(destination => location.pathname === destination.path || location.pathname.startsWith(destination.path + "/"));
  const pageTitle = location.pathname === "/amazon-crawler/agent-keys" ? "Agent Keys" : activeDestination?.label ?? "FFP Tool";

  useEffect(() => {
    document.title = `${pageTitle} · FFP Tool`;
  }, [pageTitle]);

  function handleToggleSidebar(): void {
    const nextCollapsed = !isSidebarCollapsed;
    setIsSidebarCollapsed(nextCollapsed);
    try {
      saveSidebarCollapsed(window.localStorage, nextCollapsed);
    } catch {
      // Keep navigation available even when access to storage itself is blocked.
    }
  }

  return (
    <div className="flex min-h-dvh items-start bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
      <a href="#main-content" className="sr-only z-50 rounded-md bg-blue-600 px-4 py-3 text-white focus:not-sr-only focus:fixed focus:left-4 focus:top-4">Đi tới nội dung</a>
      {isMobileNavigationOpen && isMobileViewport ? <button type="button" tabIndex={-1} aria-label="Đóng menu điều hướng" onClick={() => setIsMobileNavigationOpen(false)} className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-sm md:hidden" /> : null}
      <AppSidebar activeStoreId={activeStoreId} isCollapsed={isSidebarCollapsed} onToggle={handleToggleSidebar} isMobileViewport={isMobileViewport} isMobileOpen={isMobileNavigationOpen} onMobileClose={() => setIsMobileNavigationOpen(false)} />
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-40 flex h-16 items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-4 backdrop-blur-sm md:gap-4 md:px-6">
          <button type="button" aria-label="Mở menu điều hướng" aria-controls="app-navigation" aria-expanded={isMobileNavigationOpen} onClick={() => setIsMobileNavigationOpen(true)} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 md:hidden"><AppIcon name="panel" className="h-5 w-5" /></button>
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="hidden text-slate-500 dark:text-slate-400 lg:inline">Không gian làm việc</span>
            <span aria-hidden="true" className="hidden text-slate-300 dark:text-slate-600 lg:inline">/</span>
            <span className="truncate font-medium text-slate-800 dark:text-slate-200">{pageTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <NotificationPermissionBadge />
            <span title="Môi trường ứng dụng" className={`hidden rounded border px-2 py-0.5 text-xs font-medium uppercase tracking-wide sm:inline-block ${environment === "mock" ? "border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300" : "border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400"}`}>{environment}</span>
            <ThemeToggle />
            <OperatorSessionButton />
          </div>
        </header>
        <main id="main-content" tabIndex={-1} className="min-w-0 px-4 py-6 outline-none sm:px-6 2xl:px-8">
          <Outlet />
        </main>
      </div>
      <NotificationToastContainer />
    </div>
  );
}
