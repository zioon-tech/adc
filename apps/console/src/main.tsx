import {
  StrictMode,
  useCallback,
  useEffect,
  useState,
  type ReactNode
} from "react";
import { createRoot } from "react-dom/client";
import { windowsInstallCommand } from "../../../packages/client/src/install-command.ts";
import { AccountApp } from "./account-app.tsx";
import { WorkspaceConsent } from "./workspace-consent.tsx";
import {
  Activity,
  BookOpen,
  Bot,
  Cable,
  Check,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  Clipboard,
  Download,
  FolderRoot,
  Laptop,
  LayoutDashboard,
  RefreshCw,
  Settings,
  Smartphone,
  ShieldCheck,
  Users,
  Share2,
  X
} from "lucide-react";
import {
  BrowserRouter,
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate
} from "react-router-dom";
import { AnalyticsEffects } from "./analytics.tsx";
import { authNavigation, safeAuthReturnTo } from "./auth-navigation.ts";
import {
  AccountSettings,
  AuthLayout,
  AuthPage,
  Brand,
  CliLogin,
  apiRequest,
  type User,
  type Request
} from "./auth-ui.tsx";
import { Agents, OAuthConsent } from "./agents.tsx";
import { Landing } from "./landing.tsx";
import { Documentation } from "./docs.tsx";
import { PlatformTestingNotice } from "./platform-support.tsx";
import { DeviceSettings } from "./device-settings.tsx";
import { ConnectorUpdate } from "./connector-update.tsx";
import type { NodeReleaseUpdate } from "../../../packages/client/src/index.ts";
import { ConfirmAction } from "./dialog.tsx";
import { LanguageSelector, LocaleProvider, useI18n, type Message } from "./i18n.tsx";
import { Overview } from "./overview.tsx";
import { Projects } from "./projects.tsx";
import type { Accounts, Team, CollaborationScope } from "../../../packages/client/src/collaboration.ts";
import { AccountSelector, Teams, Sharing, InvitationPage, ShareDialog } from "./collaboration.tsx";
import { publicContentEntry } from "./public-content.ts";
import { PublicContentRoute } from "./public-site.tsx";
import "./styles.css";
import "./website-filing.css";

export interface NodeRecord {
  nodeId: string;
  accountId?: string;
  label: string;
  platform: string;
  status: string;
  online: boolean;
  lastSeenAt?: string;
  revision?: number;
  accessPolicy?: {
    rootAccess: "all" | "selected";
    rootIds: string[];
    readOnlyRootIds: string[];
    allowExecution: boolean;
    maxConcurrency: number;
  };
  effectiveCapability?: NodeRecord["capability"];
  update?: NodeReleaseUpdate;
  capability?: {
    tools: {
      name: string;
      title?: string;
      description?: string;
      risk: "read" | "write" | "execute";
      provider?: {
        kind: "mcp";
        providerId: string;
        providerName: string;
        sourceToolName: string;
      };
    }[];
    roots: { rootId: string; path?: string; label: string; writable: boolean }[];
    nodeVersion: string;
    buildId?: string;
    accessMode?: "none" | "selected" | "home" | "full";
    collaboration?: { version: 1; trustedHost: boolean; isolation: "none" | "container" | "rootless-container" | "vm"; features?: "team-root-sharing"[]; roots?: { rootId: string; path: string }[] };
  };
  resourceAuthorization?: { bindingId?: string; scope: CollaborationScope };
}
interface AuditEvent {
  eventId: string;
  invocationId?: string;
  type: string;
  payload: Record<string, any>;
  createdAt: string;
}
interface ApprovalRecord {
  approvalId: string;
  invocation: { tool: string; actor: { id: string }; args: Record<string, unknown> };
  nodeId: string;
  path?: string;
  status: string;
  createdAt: string;
  expiresAt: string;
}
type ApprovalFilter = "all" | "pending" | "resolved";
type AuditCategory =
  "all" | "dispatch" | "approval" | "task" | "node" | "grant" | "credential" | "oauth";
type PageProps = {
  request: Request;
  revision: number;
  refresh: () => void;
  onError: (value: string) => void;
  accounts?: Accounts | undefined;
  selectedTeam?: Team | undefined;
};

function ServerAuthRedirect({ to }: { to: string }) {
  useEffect(() => { window.location.replace(to); }, [to]);
  return null;
}

function App() {
  const { t } = useI18n();
  const [user, setUser] = useState<User | null>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [selectedAccount, setSelectedAccount] = useState("");
  const [accounts, setAccounts] = useState<Accounts>();
  const location = useLocation();
  const navigate = useNavigate();
  const request = useCallback(async (path: string, init: RequestInit = {}) => {
    try {
      return await apiRequest(path, { ...init, headers: { ...init.headers, ...(selectedAccount ? { "x-adc-account": selectedAccount } : {}) } });
    } catch (error) {
      if ((error as Error & { status?: number }).status === 401) setUser(null);
      throw error;
    }
  }, [selectedAccount]);
  const loadUser = useCallback(async () => {
    const result = await apiRequest("/api/v1/me");
    if (result.kind !== "session") throw new Error("Sign in to manage your account.");
    setUser(result.user);
  }, []);
  useEffect(() => {
    try {
      sessionStorage.removeItem("adc.token");
      sessionStorage.removeItem("adc.url");
    } catch {
      /* Optional storage. */
    }
    loadUser().catch((error) => {
      if (error.status === 401) setUser(null);
      else setError(error.message);
    });
  }, [loadUser]);
  useEffect(() => {
    if (!user) return;
    let active = true;
    apiRequest("/api/v1/accounts").then(result => {
      if (!active) return;
      setAccounts(result);
      if (selectedAccount && selectedAccount !== result.personalAccountId &&
          !result.teams.some((team: Team) => team.accountId === selectedAccount)) setSelectedAccount("");
    }).catch(error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [user, revision, selectedAccount]);
  // The public website remains usable while account services load.
  if (location.pathname === "/") return <Landing signedIn={!!user} />;
  if (location.pathname === "/docs" || location.pathname.startsWith("/docs/"))
    return <Documentation signedIn={!!user} />;
  if (location.pathname === "/updates" || !!publicContentEntry(location.pathname))
    return <PublicContentRoute signedIn={!!user} />;
  const legacy: Record<string, string> = {
    "/devices": "/app/devices",
    "/projects": "/app/projects",
    "/agents": "/app/agents",
    "/access": "/app/approvals",
    "/audit": "/app/activity",
    "/settings": "/app/settings"
  };
  if (legacy[location.pathname]) return <Navigate to={legacy[location.pathname]!} replace />;
  if (user === undefined)
    return (
      <AuthLayout>
        {error ? (
          <>
            <p className="form-error" role="alert">
              {error}
            </p>
            <button className="secondary" onClick={() => window.location.reload()}>
              {t("Retry")}
            </button>
          </>
        ) : (
          <p className="description" role="status">
            {t("Loading your account…")}
          </p>
        )}
      </AuthLayout>
    );
  const publicPage = ["/login", "/register", "/forgot-password", "/reset-password"].includes(
    location.pathname
  );
  const { oauth, returnTo, hosted } = authNavigation(location.search);
  if (publicPage) {
    if (
      user &&
      ["/login", "/register"].includes(location.pathname) &&
      !oauth &&
      !hosted &&
      new URLSearchParams(location.search).get("switch_account") !== "1" &&
      !new URLSearchParams(location.search).has("error")
    )
      return returnTo?.startsWith("/api/")
        ? <ServerAuthRedirect to={returnTo} />
        : <Navigate to={returnTo ?? "/app"} replace />;
    return (
      <AuthPage
        currentUser={user}
        onSwitchAccount={async () => {
          await apiRequest("/api/auth/sign-out", { method: "POST", body: "{}" });
          setUser(null);
        }}
        onLogin={async (destination) => {
          await loadUser();
          setError("");
          const accepted = safeAuthReturnTo(destination ?? null);
          if (accepted?.startsWith("/api/")) window.location.assign(accepted);
          else await navigate(accepted ?? "/app");
        }}
      />
    );
  }
  if (!user)
    return (
      <Navigate
        to={
          location.pathname === "/authorize"
            ? `/login${location.search}`
            : location.pathname === "/cli-login"
              ? `/login?return_to=${encodeURIComponent(`/cli-login${location.search}`)}`
              : location.pathname.startsWith("/invitations/")
                ? `/login?return_to=${encodeURIComponent(location.pathname)}`
              : location.pathname.startsWith("/workspace-consent/")
                ? `/login?return_to=${encodeURIComponent(location.pathname)}`
              : "/login"
        }
        replace
      />
    );
  if (location.pathname.startsWith("/workspace-consent/"))
    return <WorkspaceConsent id={location.pathname.split("/").at(-1)!} request={apiRequest} />;
  if (location.pathname === "/authorize" || location.pathname === "/cli-login") return <div>
    <AccountSelector accounts={accounts} value={selectedAccount} onChange={accountId => { setSelectedAccount(accountId); setError(""); }} />
    {location.pathname === "/authorize" ? <OAuthConsent key={selectedAccount} request={request}
      accountName={user.name || user.email}
      onSwitchAccount={async () => {
        await apiRequest("/api/auth/sign-out", { method: "POST", body: "{}" });
        setUser(null);
        await navigate(`/login${location.search}`);
      }}
      teamSelected={!!accounts?.teams.some(team => team.accountId === selectedAccount)} /> : <CliLogin key={selectedAccount} request={request} />}
  </div>;
  const refresh = () => setRevision((value) => value + 1);
  const selectedTeam = accounts?.teams.find(team => team.accountId === selectedAccount);
  const selectAccount = (accountId: string) => { setSelectedAccount(accountId); setError(""); refresh(); };
  const props = { request, revision, refresh, onError: setError, accounts, selectedTeam };
  const navigation: [string, Message, ReactNode][] = [
    ["/app", "Overview", <LayoutDashboard />],
    ["/app/devices", "Devices", <Cable />],
    ["/app/agents", "Agent access", <Bot />],
    ["/app/teams", "Teams", <Users />],
    ["/app/sharing", "Sharing", <Share2 />],
    ["/app/approvals", "Approvals", <ShieldCheck />],
    ["/app/activity", "Activity", <Activity />],
    ["/app/projects", "Projects", <FolderRoot />],
    ["/app/settings", "Account", <Settings />]
  ];
  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <AccountSelector accounts={accounts} value={selectedAccount} onChange={selectAccount} />
        <nav aria-label={t("Open console")}>
          {navigation.map(([to, label, icon]) => (
            <NavLink key={to} to={to} end={to === "/app"} title={t(label)}>
              {icon}
              <span>{t(label)}</span>
            </NavLink>
          ))}
        </nav>
        <div className="connection">
          <span className="avatar">{user.name.slice(0, 1).toUpperCase()}</span>
          <div>
            <strong>{user.name}</strong>
            <span>{user.email}</span>
          </div>
        </div>
      </aside>
      <main>
        <header className="topbar">
          <LinkHome />
          <NavLink className="console-docs" to="/docs">
            <BookOpen size={14} />
            {t("Docs")}
          </NavLink>
          <LanguageSelector />
          <button className="icon-button" aria-label={t("Refresh")} onClick={refresh}>
            <RefreshCw size={16} />
          </button>
        </header>
        {error ? (
          <div className="error-bar" role="alert">
            <span>{error}</span>
            <button className="icon-button" aria-label={t("Dismiss")} onClick={() => setError("")}>
              <X size={16} />
            </button>
          </div>
        ) : null}
        <Routes key={selectedAccount}>
          <Route
            path="/app"
            element={<Overview request={request} revision={revision} onError={setError} />}
          />
          <Route path="/app/devices" element={<Devices {...props} />} />
          <Route path="/app/projects" element={<Projects {...props} />} />
          <Route path="/app/agents" element={<Agents {...props} />} />
          <Route path="/app/teams" element={<Teams {...props} selected={selectedTeam} select={selectAccount} />} />
          <Route path="/app/sharing" element={<Sharing {...props} user={user} team={selectedTeam} />} />
          <Route path="/invitations/:invitationId" element={<InvitationPage request={request} refresh={refresh} />} />
          <Route path="/app/approvals" element={<Access {...props} />} />
          <Route path="/app/activity" element={<Audit {...props} />} />
          <Route
            path="/app/settings"
            element={
              <AccountSettings
                user={user}
                request={request}
                onUpdate={loadUser}
                onLogout={async () => {
                  await request("/api/auth/sign-out", { method: "POST", body: "{}" });
                  setUser(null);
                  setError("");
                  await navigate("/login");
                }}
              />
            }
          />
          <Route path="*" element={<Navigate to="/app" replace />} />
        </Routes>
      </main>
    </div>
  );
}
function LinkHome() {
  const { t } = useI18n();
  return (
    <NavLink className="console-home" to="/">
      {t("Back to home")}
    </NavLink>
  );
}
function PageHeader({
  title,
  count,
  action
}: {
  title: string;
  count?: number;
  action?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div>
        <h1>{title}</h1>
        {count !== undefined ? <span className="count">{count}</span> : null}
      </div>
      {action}
    </div>
  );
}
function Empty({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <div className="empty">
      {icon}
      <span>{label}</span>
    </div>
  );
}

function PaginationControls({
  page,
  hasPrevious,
  hasNext,
  loading,
  onPrevious,
  onNext
}: {
  page: number;
  hasPrevious: boolean;
  hasNext: boolean;
  loading: boolean;
  onPrevious: () => void;
  onNext: () => void;
}) {
  const { t } = useI18n();
  if (!hasPrevious && !hasNext) return null;
  return (
    <div className="table-pagination" aria-busy={loading}>
      <button className="secondary" disabled={!hasPrevious || loading} onClick={onPrevious}>
        <ChevronLeft size={15} />
        {t("Previous")}
      </button>
      <span>{t("Page {page}", { page })}</span>
      <button className="secondary" disabled={!hasNext || loading} onClick={onNext}>
        {t("Next")}
        <ChevronRight size={15} />
      </button>
    </div>
  );
}

function Devices({ request, revision, refresh, onError, accounts, selectedTeam }: PageProps) {
  const { t, term, date } = useI18n();
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<NodeRecord>();
  const [sharing, setSharing] = useState<NodeRecord>();
  const [updating, setUpdating] = useState<NodeRecord>();
  const manager = !selectedTeam || selectedTeam.membership.role !== "member";
  const [action, setAction] = useState<{ node: NodeRecord; kind: "delete" | "revoke" }>();
  const [search, setSearch] = useState(""),
    [filter, setFilter] = useState("active");
  const [notice, setNotice] = useState<Message>();
  const visibleNodes = nodes.filter(
    (node) =>
      (filter === "all" || node.status === filter) &&
      node.label.toLowerCase().includes(search.toLowerCase())
  );
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string }>();
  const [installation, setInstallation] = useState<{
    installerUrl: string;
    windowsInstallerUrl: string;
    downloadUrl: string;
    controlPlaneUrl: string;
    androidPreviewUrl?: string;
  }>();
  const [installPlatform, setInstallPlatform] = useState<"unix" | "windows" | "wsl" | "android">(
    "unix"
  );
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    let disposed = false,
      loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const body = await request("/api/v1/nodes");
        if (!disposed) {
          setNodes(body.nodes);
          setLoaded(true);
        }
      } catch (error) {
        if (!disposed) onError((error as Error).message);
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      setNow(Date.now());
      void load();
    }, 5000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [request, revision, onError]);
  const createCode = async () => {
    setCreating(true);
    try {
      const release = await request("/api/v1/node-installation");
      if (!release.available)
        throw new Error(
          t("Device downloads are not available yet. Contact the installation administrator.")
        );
      setInstallation(release);
      setCopied(false);
      setPairing(
        await request("/api/v1/pairing-codes", {
          method: "POST",
          body: JSON.stringify({ ttlSeconds: 600 })
        })
      );
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setCreating(false);
    }
  };
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const unixCommand =
    pairing && installation
      ? `curl -fsSL ${quote(installation.installerUrl)} | sh -s -- --url ${quote(installation.controlPlaneUrl)} --download-url ${quote(installation.downloadUrl)} --code ${quote(pairing.code)}`
      : "";
  const windowsCommand =
    pairing && installation
      ? windowsInstallCommand(installation.windowsInstallerUrl, {
          url: installation.controlPlaneUrl,
          downloadUrl: installation.downloadUrl,
          code: pairing.code
        })
      : "";
  const androidPairing =
    pairing && installation
      ? `ADC HTTPS URL: ${installation.controlPlaneUrl}\nPairing code: ${pairing.code}`
      : "";
  const command =
    installPlatform === "windows"
      ? windowsCommand
      : installPlatform === "android"
        ? androidPairing
        : unixCommand;
  const modes: Record<string, Message> = {
    none: "No access",
    selected: "Selected folders",
    home: "Home directory",
    full: "Full device trust"
  };
  return (
    <section className="page">
      <PageHeader
        title={t("Devices")}
        count={nodes.length}
        action={manager ?
          <button className="primary" disabled={creating} onClick={createCode}>
            <CirclePlus size={16} />
            {t("Pair device")}
          </button>
        : undefined}
      />
      <p className="description">
        {t("Folders are managed on the device and update here automatically.")}
      </p>
      {pairing ? (
        <div className="install-card">
          <div className="install-heading">
            <strong>{t("Connect this device")}</strong>
            <span>{t("Expires {date}", { date: date(pairing.expiresAt) })}</span>
            <button
              className="icon-button"
              aria-label={t("Close")}
              onClick={() => setPairing(undefined)}
            >
              <X size={16} />
            </button>
          </div>
          <div className="install-platforms" role="group" aria-label={t("Device platform")}>
            {(
              [
                ["unix", "macOS / Linux"],
                ["windows", "Windows PowerShell"],
                ["wsl", "WSL"],
                ["android", "Android"]
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={installPlatform === value}
                onClick={() => {
                  setInstallPlatform(value);
                  setCopied(false);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {installPlatform === "windows" || installPlatform === "android" ? (
            <PlatformTestingNotice />
          ) : null}
          <p>
            {t(
              installPlatform === "windows"
                ? "Run this command in Windows PowerShell. No preinstalled curl, shell or Node.js is required."
                : installPlatform === "android"
                  ? "Download the Android APK, allow installation from this browser when Android asks, then enter these values in ADC Mobile Node."
                  : installPlatform === "wsl"
                    ? "Run this command inside WSL to connect the Linux environment, not the Windows host."
                    : "Run this command in a terminal on your Mac or Linux device. Choose access during setup, or leave folders for later."
            )}
          </p>
          <pre>
            <code>{command}</code>
          </pre>
          <div className="install-footer">
            <span>
              {t(
                installPlatform === "android"
                  ? "This APK uses a development signing key and requires manual installation and updates."
                  : "Installs the connector and starts it in the background. Your device will appear below automatically."
              )}
            </span>
            {installPlatform === "android" ? (
              installation?.androidPreviewUrl ? (
                <a className="secondary" href={installation.androidPreviewUrl}>
                  <Download size={16} />
                  {t("Download Android APK")}
                </a>
              ) : (
                <button className="secondary" disabled>
                  <Download size={16} />
                  {t("Android APK is not available on this installation.")}
                </button>
              )
            ) : (
              <button
                className="secondary"
                disabled={now >= Date.parse(pairing.expiresAt)}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(command);
                    setCopied(true);
                  } catch {
                    onError(t("Could not copy. Select and copy the command above."));
                  }
                }}
              >
                {copied ? <Check size={16} /> : <Clipboard size={16} />}
                {t(
                  now >= Date.parse(pairing.expiresAt)
                    ? "Code expired"
                    : copied
                      ? "Copied"
                      : "Copy command"
                )}
              </button>
            )}
          </div>
        </div>
      ) : null}
      {notice ? (
        <p className="notice" role="status">
          {t(notice)}
        </p>
      ) : null}
      {editing ? (
        <DeviceSettings
          key={editing.nodeId}
          node={editing}
          request={request}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            setNotice("Device updated.");
            refresh();
          }}
          onRevoke={() => {
            setAction({ node: editing, kind: "revoke" });
            setEditing(undefined);
          }}
        />
      ) : null}
      {action ? (
        <ConfirmAction
          title={t(action.kind === "delete" ? "Delete device {name}?" : "Revoke device {name}?", {
            name: action.node.label
          })}
          description={t(
            action.kind === "delete"
              ? "The device will be removed and its access stopped. Local files and execution history are kept. Before pairing again, run adc-node unpair --confirm {nodeId} on that device."
              : "Agents will lose access to this device. The device stays listed for your records.",
            { nodeId: action.node.nodeId }
          )}
          actionLabel={t(action.kind === "delete" ? "Delete" : "Revoke")}
          onClose={() => setAction(undefined)}
          onConfirm={async () => {
            await request(
              `/api/v1/nodes/${action.node.nodeId}${action.kind === "revoke" ? "/revoke" : ""}`,
              {
                method: action.kind === "delete" ? "DELETE" : "POST",
                body: JSON.stringify(
                  action.kind === "delete" ? { revision: action.node.revision ?? 1 } : {}
                )
              }
            );
            setNotice(action.kind === "delete" ? "Device deleted." : "Device revoked.");
            refresh();
          }}
        />
      ) : null}
      <div className="resource-toolbar">
        <input
          aria-label={t("Search devices")}
          placeholder={t("Search devices")}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select
          aria-label={t("Status")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        >
          <option value="active">{t("Active")}</option>
          <option value="revoked">{t("Revoked")}</option>
          <option value="all">{t("All")}</option>
        </select>
      </div>
      {nodes.some(node => node.update?.state === "update_available") ? <p className="notice" role="status">
          {t("{count} devices have Connector updates.", { count: nodes.filter(node => node.update?.state === "update_available").length })}
      </p> : null}
      <div className="device-grid">
        {visibleNodes.map((node) => (
          <article className="device-card" key={node.nodeId}>
            <div className="device-heading">
              {node.platform === "android" ? (
                <Smartphone size={24} strokeWidth={1.4} />
              ) : (
                <Laptop size={24} strokeWidth={1.4} />
              )}
              <div className="device-states">
                {node.update?.state === "update_available" ? (
                  <button
                    className="state pending"
                    onClick={() => setUpdating(node)}
                    title={t("Latest version: {version}", {
                      version: node.update.latest.version
                    })}
                  >
                    {t("Update to {version}", { version: node.update.latest.version })}
                  </button>
                ) : null}
                {node.platform !== "android" && (!node.update || node.update.state === "unknown") ? <span className="state pending" title={t("The release or device version could not be confirmed.")}>{t("Update status unknown")}</span> : null}
                {node.update?.state === "ahead" ? <span className="state active">{t("Newer than published")}</span> : null}
                <span
                  className={`state ${node.status === "revoked" ? "revoked" : node.online ? "active" : "offline"}`}
                >
                  {term(node.status === "revoked" ? "revoked" : node.online ? "online" : "offline")}
                </span>
              </div>
            </div>
            <h2>{node.label}</h2>
            <p className="hint">
              {node.platform === "darwin"
                ? "macOS"
                : node.platform === "win32"
                  ? "Windows"
                  : node.platform === "android"
                    ? "Android"
                    : node.platform}{" "}
              · {node.capability?.nodeVersion ?? "—"}
            </p>
            <div className="device-scope">
              <strong>{t(modes[node.capability?.accessMode ?? "selected"]!)}</strong>
              <div className="folder-tags">
                {(node.effectiveCapability ?? node.capability)?.roots.length ? (
                  (node.effectiveCapability ?? node.capability)!.roots.map((root) => (
                    <span key={root.rootId} title={root.path ?? root.label}>
                      <FolderRoot size={13} />
                      {root.path ?? root.label}
                      <small>{t(root.writable ? "Write" : "Read")}</small>
                    </span>
                  ))
                ) : (
                  <span>{t("No folders exposed yet")}</span>
                )}
              </div>
            </div>
            <div className="device-footer">
              <span className="hint">
                {t("Last seen")}
                <br />
                {node.lastSeenAt ? date(node.lastSeenAt) : t("Never")}
              </span>
              <div className="row-actions">
                {node.status === "active" && manager && node.accountId === (selectedTeam?.accountId ?? accounts?.personalAccountId) ? (
                  <button className="secondary" onClick={() => setEditing(node)}>
                    {t("Manage")}
                  </button>
                ) : null}
                {node.status === "active" && manager && node.accountId === (selectedTeam?.accountId ?? accounts?.personalAccountId) ? <button className="secondary" onClick={() => setSharing(node)}>{t("Share")}</button> : null}
                {manager && node.accountId === (selectedTeam?.accountId ?? accounts?.personalAccountId) ? <button
                  className="secondary danger"
                  onClick={() => setAction({ node, kind: "delete" })}
                >
                  {t("Delete")}
                </button> : <NavLink className="secondary" to="/app/sharing">{t("Sharing")}</NavLink>}
              </div>
            </div>
          </article>
        ))}
      </div>
      {sharing ? <ShareDialog node={sharing} request={request} teams={accounts?.teams ?? []} onClose={() => setSharing(undefined)} onSaved={refresh} /> : null}
      {updating ? <ConnectorUpdate node={updating} request={request} onClose={() => setUpdating(undefined)} /> : null}
      {loaded && nodes.length > 0 && !visibleNodes.length ? (
        <Empty icon={<Cable />} label={t("No matching devices")} />
      ) : null}
      {!nodes.length ? (
        <div className="card">
          <Empty icon={<Cable />} label={t(loaded ? "No devices" : "Loading…")} />
          <p className="description centered">
            {t("Pair a device to bring its tools and files to your agents.")}
          </p>
        </div>
      ) : null}
      <details className="local-help">
        <summary>{t("Manage local access")}</summary>
        <p className="description">
          {t("Run on the device. Changes take effect without restarting the connector.")}
        </p>
        <div className="local-commands">
          <div>
            <strong>{t("Selected folders")}</strong>
            <pre>
              <code>
                {
                  'adc-node roots add "/path/to/folder"\nadc-node roots list\nadc-node roots remove root_id'
                }
              </code>
            </pre>
          </div>
          <div>
            <strong>{t("Home directory")}</strong>
            <pre>
              <code>adc-node access home</code>
            </pre>
          </div>
          <div>
            <strong>{t("Full device trust")}</strong>
            <pre>
              <code>adc-node access full</code>
            </pre>
            <p className="hint">
              {t(
                "Full trust uses the connector user's OS permissions, without ADC command or protected-file filters."
              )}
            </p>
          </div>
          <div>
            <strong>{t("No access")}</strong>
            <pre>
              <code>adc-node access none</code>
            </pre>
          </div>
        </div>
      </details>
    </section>
  );
}
function Access({ request, revision, refresh, onError }: PageProps) {
  const { t, term, date } = useI18n();
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [filter, setFilter] = useState<ApprovalFilter>("all");
  const [cursor, setCursor] = useState<string | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<string | null>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    if (filter !== "all") query.set("status", filter);
    setLoading(true);
    request(`/api/v1/approvals?${query}`)
      .then((body) => {
        if (!active) return;
        setApprovals(body.approvals);
        setNextCursor(body.nextCursor);
        setPendingCount(body.pendingCount);
      })
      .catch((error) => {
        if (active) onError(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [request, revision, onError, cursor, filter]);
  const changeFilter = (value: ApprovalFilter) => {
    setFilter(value);
    setCursor(null);
    setCursorHistory([]);
    setNextCursor(null);
  };
  const nextPage = () => {
    if (!nextCursor) return;
    setCursorHistory((history) => [...history, cursor]);
    setCursor(nextCursor);
  };
  const previousPage = () => {
    if (!cursorHistory.length) return;
    setCursor(cursorHistory.at(-1) ?? null);
    setCursorHistory((history) => history.slice(0, -1));
  };
  const resolve = async (approvalId: string, decision: "approved" | "denied") => {
    setBusy(approvalId);
    try {
      await request(`/api/v1/approvals/${approvalId}`, {
        method: "POST",
        body: JSON.stringify({ decision })
      });
      refresh();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setBusy("");
    }
  };
  return (
    <section className="page">
      <PageHeader title={t("Approvals")} count={pendingCount} />
      <div className="table-toolbar">
        <div className="filter-tabs" aria-label={t("Filter approvals")}>
          {(
            [
              ["all", "All"],
              ["pending", "Pending"],
              ["resolved", "Resolved"]
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              aria-pressed={filter === value}
              disabled={loading && filter === value}
              onClick={() => changeFilter(value)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>
      <div className="table-wrap" aria-busy={loading}>
        <table>
          <thead>
            <tr>
              {(["Requested", "Tool", "Agent", "Device", "Path", "Status"] as const).map(
                (title) => (
                  <th key={title}>{t(title)}</th>
                )
              )}
              <th aria-label={t("Actions")} />
            </tr>
          </thead>
          <tbody>
            {approvals.map((item) => (
              <tr key={item.approvalId}>
                <td>{date(item.createdAt)}</td>
                <td>
                  <strong>{item.invocation.tool}</strong>
                  <details>
                    <summary>{t("Requested arguments")}</summary>
                    <pre className="approval-args">
                      {JSON.stringify(item.invocation.args, null, 2)}
                    </pre>
                  </details>
                </td>
                <td>
                  <code>{item.invocation.actor.id}</code>
                </td>
                <td>
                  <code>{item.nodeId}</code>
                </td>
                <td>
                  <code>
                    {item.path ??
                      String(item.invocation.args.path ?? item.invocation.args.cwd ?? "—")}
                  </code>
                </td>
                <td>
                  <span className={`state ${item.status}`}>{term(item.status)}</span>
                </td>
                <td>
                  <div className="row-actions">
                    <button
                      className="icon-button"
                      aria-label={t("Approve")}
                      disabled={
                        busy === item.approvalId ||
                        item.status !== "pending" ||
                        Date.parse(item.expiresAt) <= Date.now()
                      }
                      onClick={() => resolve(item.approvalId, "approved")}
                    >
                      <Check size={16} />
                    </button>
                    <button
                      className="icon-button danger"
                      aria-label={t("Deny")}
                      disabled={busy === item.approvalId || item.status !== "pending"}
                      onClick={() => resolve(item.approvalId, "denied")}
                    >
                      <X size={16} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!loading && !approvals.length ? (
          <Empty icon={<ShieldCheck />} label={t("No approvals")} />
        ) : null}
      </div>
      <PaginationControls
        page={cursorHistory.length + 1}
        hasPrevious={cursorHistory.length > 0}
        hasNext={!!nextCursor}
        loading={loading}
        onPrevious={previousPage}
        onNext={nextPage}
      />
    </section>
  );
}
function Audit({ request, revision, onError }: PageProps) {
  const { t, term, date } = useI18n();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [category, setCategory] = useState<AuditCategory>("all");
  const [cursor, setCursor] = useState<string | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<string | null>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    if (category !== "all") query.set("category", category);
    setLoading(true);
    request(`/api/v1/audit?${query}`)
      .then((body) => {
        if (!active) return;
        setEvents(body.events);
        setNextCursor(body.nextCursor);
      })
      .catch((error) => {
        if (active) onError(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [request, revision, onError, cursor, category]);
  const changeCategory = (value: AuditCategory) => {
    setCategory(value);
    setCursor(null);
    setCursorHistory([]);
    setNextCursor(null);
  };
  const nextPage = () => {
    if (!nextCursor) return;
    setCursorHistory((history) => [...history, cursor]);
    setCursor(nextCursor);
  };
  const previousPage = () => {
    if (!cursorHistory.length) return;
    setCursor(cursorHistory.at(-1) ?? null);
    setCursorHistory((history) => history.slice(0, -1));
  };
  const categories: Array<[AuditCategory, Message]> = [
    ["all", "All activity"],
    ["dispatch", "Dispatches"],
    ["approval", "Approvals"],
    ["task", "Tasks"],
    ["node", "Devices"],
    ["grant", "Agent access"],
    ["credential", "Credentials"],
    ["oauth", "OAuth"]
  ];
  return (
    <section className="page">
      <PageHeader title={t("Activity")} />
      <div className="table-toolbar">
        <label className="table-filter">
          <span>{t("Filter activity")}</span>
          <select
            value={category}
            disabled={loading}
            onChange={(event) => changeCategory(event.target.value as AuditCategory)}
          >
            {categories.map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="table-wrap" aria-busy={loading}>
        <table>
          <thead>
            <tr>
              {(
                ["Time", "Event", "Invocation", "Device", "Path", "Decision / Status"] as const
              ).map((title) => (
                <th key={title}>{t(title)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.eventId}>
                <td>{date(event.createdAt)}</td>
                <td>{event.type}</td>
                <td>
                  <code>{event.invocationId ?? "—"}</code>
                </td>
                <td>
                  <code>{event.payload.nodeId ?? "—"}</code>
                </td>
                <td>
                  <code>{event.payload.path ?? "—"}</code>
                </td>
                <td>
                  {term(event.payload.policyDecision?.reasonCode ?? event.payload.status ?? "—")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!loading && !events.length ? (
          <Empty icon={<Activity />} label={t("No activity yet")} />
        ) : null}
      </div>
      <PaginationControls
        page={cursorHistory.length + 1}
        hasPrevious={cursorHistory.length > 0}
        hasNext={!!nextCursor}
        loading={loading}
        onPrevious={previousPage}
        onNext={nextPage}
      />
    </section>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LocaleProvider>
      <BrowserRouter>
        <AnalyticsEffects />
        {document.querySelector('meta[name="zioon-account-app"]') ? <AccountApp /> : <App />}
      </BrowserRouter>
    </LocaleProvider>
  </StrictMode>
);
