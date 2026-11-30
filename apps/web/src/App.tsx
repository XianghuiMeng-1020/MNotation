import { Suspense, lazy, useEffect, useRef, useState, type ReactElement } from "react";
import { useI18n } from "./lib/i18n";
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import "./App.css";
import { AdminGuard } from "./components/AdminGuard";
import { CommandPalette } from "./components/CommandPalette";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { useTheme } from "./lib/theme";
import { api } from "./lib/api";
import { ENABLE_ACTIVE_LEARNING } from "./lib/featureFlags";
import { getSessionId, getConsent } from "./lib/storage";

import { WelcomePage } from "./pages/user/WelcomePage";
import { UserStartPage } from "./pages/user/UserStartPage";
import { UserPhaseManualPage } from "./pages/user/UserPhaseManualPage";
import { UserNormalLlmPage } from "./pages/user/UserNormalLlmPage";
import { UserActiveManualPage } from "./pages/user/UserActiveManualPage";
import { UserActiveLlmPage } from "./pages/user/UserActiveLlmPage";
import { UserVisualizationPage } from "./pages/user/UserVisualizationPage";
import { UserSurveyPage } from "./pages/user/UserSurveyPage";
import { SharePage } from "./pages/share/SharePage";

import { AdminConfigPage as V1AdminConfigPage } from "./pages/admin/AdminConfigPage";
import { AdminDashboardNormalPage } from "./pages/admin/AdminDashboardNormalPage";
import { AdminDashboardOverallPage } from "./pages/admin/AdminDashboardOverallPage";
import { AdminLoginPage } from "./pages/admin/AdminLoginPage";
import { AdminUnitsPage } from "./pages/admin/AdminUnitsPage";
import { AdminOpsPage } from "./pages/admin/AdminOpsPage";

const HomePage = lazy(() => import("./pages/HomePage").then((m) => ({ default: m.HomePage })));
const LoginPage = lazy(() => import("./pages/auth/LoginPage").then((m) => ({ default: m.LoginPage })));
const ProjectListPage = lazy(() => import("./pages/projects/ProjectListPage").then((m) => ({ default: m.ProjectListPage })));
const ProjectDetailPage = lazy(() => import("./pages/projects/ProjectDetailPage").then((m) => ({ default: m.ProjectDetailPage })));
const CreateProjectPage = lazy(() => import("./pages/projects/CreateProjectPage").then((m) => ({ default: m.CreateProjectPage })));
const ProjectSettingsPage = lazy(() => import("./pages/projects/ProjectSettingsPage").then((m) => ({ default: m.ProjectSettingsPage })));
const LabelingPage = lazy(() => import("./pages/labeling/LabelingPage").then((m) => ({ default: m.LabelingPage })));
const Phase2ReviewPage = lazy(() => import("./pages/labeling/Phase2ReviewPage").then((m) => ({ default: m.Phase2ReviewPage })));
const ReannotatePage = lazy(() => import("./pages/labeling/ReannotatePage").then((m) => ({ default: m.ReannotatePage })));
const Phase2AdminPage = lazy(() => import("./pages/admin/Phase2AdminPage").then((m) => ({ default: m.Phase2AdminPage })));
const ConflictResolutionPage = lazy(() => import("./pages/labeling/ConflictResolutionPage").then((m) => ({ default: m.ConflictResolutionPage })));
const V2WelcomePage = lazy(() => import("./pages/labeling/WelcomePage").then((m) => ({ default: m.WelcomePage })));
const SurveyPage = lazy(() => import("./pages/labeling/SurveyPage").then((m) => ({ default: m.SurveyPage })));
const IrrAnalysisPage = lazy(() => import("./pages/analysis/IrrAnalysisPage").then((m) => ({ default: m.IrrAnalysisPage })));
const VisualizationPage = lazy(() => import("./pages/analysis/VisualizationPage").then((m) => ({ default: m.VisualizationPage })));
const ExportPage = lazy(() => import("./pages/analysis/ExportPage").then((m) => ({ default: m.ExportPage })));
const AdminDashboardPage = lazy(() => import("./pages/admin/AdminDashboardPage").then((m) => ({ default: m.AdminDashboardPage })));
const ProductivityPage = lazy(() => import("./pages/analysis/ProductivityPage").then((m) => ({ default: m.ProductivityPage })));
const DataItemsListPage = lazy(() => import("./pages/projects/DataItemsListPage").then((m) => ({ default: m.DataItemsListPage })));

/** The old /llm page called endpoints that no longer exist; bookmarks go to the Phase 2 review page. */
function LegacyLlmRedirect() {
  const { projectId = "" } = useParams();
  return <Navigate to={`/projects/${projectId}/review`} replace />;
}

/** Project pages need a session. The page renders at once; if the server says nobody is signed in, go to the sign-in page. */
function RequireSignIn({ children }: { children: ReactElement }) {
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    let live = true;
    api.me().catch((e) => { if (live && e?.status === 401) setSignedOut(true); });
    return () => { live = false; };
  }, []);
  return signedOut ? <Navigate to="/login" replace /> : children;
}

/** The V1 workshop tool talks to a separate hosted backend that this repository does not contain.
 *  Off by default (VITE_ENABLE_V1_WORKSHOP=true enables it for deployments that proxy to that backend). */
const V1_WORKSHOP = import.meta.env.VITE_ENABLE_V1_WORKSHOP === "true";
function V1Gate({ children }: { children: ReactElement }) {
  const { t } = useI18n();
  if (V1_WORKSHOP) return children;
  return (
    <div className="page" style={{ maxWidth: 560 }} data-testid="v1-unavailable">
      <div className="card">
        <h2 style={{ marginTop: 0 }}>{t("v1.unavailableTitle")}</h2>
        <p>{t("v1.unavailableBody")}</p>
        <Link className="btn primary" to="/projects">{t("v1.unavailableCta")}</Link>
      </div>
    </div>
  );
}

function ThemeToggle() {
  const { theme, toggle } = useTheme();
  return (
    <button type="button" className="btn sm" onClick={toggle} aria-label={theme === "dark" ? "Light mode" : "Dark mode"}>
      {theme === "dark" ? "☀️" : "🌙"}
    </button>
  );
}

/** Who is signed in, and a way to sign out (the session cookie is HttpOnly, so the browser cannot clear it itself). */
function AccountMenu() {
  const { t } = useI18n();
  const location = useLocation();
  const nav = useNavigate();
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.me().then((r: any) => { if (live) setEmail(r?.user?.email ?? null); }).catch(() => { if (live) setEmail(null); });
    return () => { live = false; };
  }, [location.pathname]);
  if (!email) return null;
  return (
    <span className="account-menu" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginRight: 8, minWidth: 0, flexShrink: 1 }}>
      <span data-testid="signed-in-as" className="signed-in-as" title={email} style={{ fontSize: 12, color: "var(--text-secondary)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("auth.signedInAs", { email })}</span>
      <button type="button" className="btn sm" data-testid="sign-out" onClick={async () => {
        try { await api.logout(); } finally { setEmail(null); nav("/login"); }
      }}>{t("auth.signOut")}</button>
    </span>
  );
}

function sanitizePageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const sensitiveKeys = ["token", "session_id", "sessionId", "auth", "authorization"];
    for (const key of sensitiveKeys) {
      if (u.searchParams.has(key)) u.searchParams.set(key, "***");
    }
    return u.toString();
  } catch {
    return raw
      .replace(/([?&](?:token|session_id|sessionId|auth|authorization)=)[^&]*/gi, "$1***");
  }
}

function App() {
  const location = useLocation();
  const pathnameRef = useRef<string | null>(null);

  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      if (!getConsent()) return;
      api.reportClientError({
        message: event.message || "window_error",
        stack: event.error?.stack,
        page: sanitizePageUrl(window.location.href)
      }).catch(() => undefined);
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      if (!getConsent()) return;
      const reason = event.reason instanceof Error ? event.reason : new Error(String(event.reason));
      api.reportClientError({
        message: `unhandled_rejection: ${reason.message}`,
        stack: reason.stack,
        page: sanitizePageUrl(window.location.href)
      }).catch(() => undefined);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => { window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onRejection); };
  }, []);

  useEffect(() => {
    const sessionId = getSessionId();
    const path = location.pathname;
    if (!sessionId || !path || !getConsent()) return;
    const entered = Date.now();
    pathnameRef.current = path;
    api.recordPageViewEnter(sessionId, path, entered).catch(() => undefined);
    return () => {
      if (pathnameRef.current) {
        api.recordPageViewLeave(sessionId, pathnameRef.current, Date.now()).catch(() => undefined);
        pathnameRef.current = null;
      }
    };
  }, [location.pathname]);

  return (
    <>
      {/* Top Nav — V2 style */}
      <nav className="top-nav">
        <Link to="/" className="top-nav-logo">MNotation</Link>
        <span style={{ flex: 1 }} />
        <AccountMenu />
        <ThemeToggle />
        <LanguageSwitcher />
      </nav>
      <CommandPalette />

      <Suspense
        fallback={
          <div className="page">
            <div className="card" style={{ textAlign: "center", color: "var(--text-muted)" }}>
              <span className="spinner" aria-label="loading" />
            </div>
          </div>
        }
      >
      <Routes>
        {/* ─── V1 User routes (original labeling tool) ─────────────── */}
        <Route path="/welcome" element={<V1Gate><WelcomePage /></V1Gate>} />
        <Route path="/user/start" element={<V1Gate><UserStartPage /></V1Gate>} />
        <Route path="/user/normal/manual" element={<V1Gate><UserPhaseManualPage phase="normal" /></V1Gate>} />
        <Route path="/user/normal/llm" element={<V1Gate><UserNormalLlmPage /></V1Gate>} />
        <Route path="/user/visualization" element={<V1Gate><UserVisualizationPage /></V1Gate>} />
        {ENABLE_ACTIVE_LEARNING && (
          <>
            <Route path="/user/active/manual" element={<V1Gate><UserActiveManualPage /></V1Gate>} />
            <Route path="/user/active/llm" element={<V1Gate><UserActiveLlmPage /></V1Gate>} />
          </>
        )}
        <Route path="/user/survey" element={<V1Gate><UserSurveyPage /></V1Gate>} />

        {/* ─── V1 Admin routes ─────────────────────────────────────── */}
        <Route path="/admin" element={<V1Gate><Navigate to="/admin/login" replace /></V1Gate>} />
        <Route path="/admin/login" element={<V1Gate><AdminLoginPage /></V1Gate>} />
        <Route path="/admin/dashboard" element={<V1Gate><AdminGuard><AdminDashboardNormalPage /></AdminGuard></V1Gate>} />
        <Route path="/admin/dashboard/normal" element={<V1Gate><AdminGuard><AdminDashboardNormalPage /></AdminGuard></V1Gate>} />
        <Route path="/admin/dashboard/overall" element={<V1Gate><AdminGuard><AdminDashboardOverallPage /></AdminGuard></V1Gate>} />
        <Route path="/admin/config" element={<V1Gate><AdminGuard><V1AdminConfigPage /></AdminGuard></V1Gate>} />
        <Route path="/admin/units" element={<V1Gate><AdminGuard><AdminUnitsPage /></AdminGuard></V1Gate>} />
        <Route path="/admin/ops" element={<V1Gate><AdminGuard><AdminOpsPage /></AdminGuard></V1Gate>} />

        {/* ─── V1 Share route ─────────────────────────────────────── */}
        <Route path="/share/:token" element={<V1Gate><SharePage /></V1Gate>} />

        {/* ─── V2 Project routes (new multi-project features) ─────── */}
        <Route path="/" element={<HomePage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/projects" element={<ProjectListPage />} />
        <Route path="/projects/new" element={<RequireSignIn><CreateProjectPage /></RequireSignIn>} />
        <Route path="/projects/:projectId" element={<RequireSignIn><ProjectDetailPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/settings" element={<RequireSignIn><ProjectSettingsPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/welcome" element={<RequireSignIn><V2WelcomePage /></RequireSignIn>} />
        <Route path="/projects/:projectId/label" element={<RequireSignIn><LabelingPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/review" element={<RequireSignIn><Phase2ReviewPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/review/admin" element={<RequireSignIn><Phase2AdminPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/reannotate" element={<RequireSignIn><ReannotatePage /></RequireSignIn>} />
        <Route path="/projects/:projectId/llm" element={<RequireSignIn><LegacyLlmRedirect /></RequireSignIn>} />
        <Route path="/projects/:projectId/conflicts" element={<RequireSignIn><ConflictResolutionPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/visualization" element={<RequireSignIn><VisualizationPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/survey" element={<RequireSignIn><SurveyPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/irr" element={<RequireSignIn><IrrAnalysisPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/export" element={<RequireSignIn><ExportPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/productivity" element={<RequireSignIn><ProductivityPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/data-items" element={<RequireSignIn><DataItemsListPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/admin" element={<RequireSignIn><AdminDashboardPage /></RequireSignIn>} />
        <Route path="/projects/:projectId/admin/config" element={<RequireSignIn><V1AdminConfigPage /></RequireSignIn>} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
    </>
  );
}

export default App;
