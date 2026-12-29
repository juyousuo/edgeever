import type { Context } from "hono";
import type { ConnectorRegistry } from "@edgeever/connectors";
import type { TokenNotebookAccess, TokenNotebookAccessLevel } from "@edgeever/shared";
import type { CloudflareStorageBindings } from "./cloudflare-storage-adapter";
import type { StorageAdapter } from "./storage-contract";
import type { PosterRenderRequest, requestPosterRender } from "./poster-render-service";

export type CloudflareAiMarkdownResult =
  | { format?: "markdown"; data?: string; markdown?: string; mimeType?: string; error?: undefined }
  | { format: "error"; error: string; data?: undefined };

export type CloudflareAiBinding = {
  toMarkdown?: (
    files: Array<{ name: string; blob: Blob }>,
  ) => Promise<CloudflareAiMarkdownResult[] | CloudflareAiMarkdownResult>;
};

export type Bindings = {
  /** Optional Cloudflare Workers AI binding used for native text-layer PDF-to-Markdown conversion. */
  AI?: CloudflareAiBinding;
  /** Runtime driver for public-only egress; no platform-specific business logic. */
  publicNetworkFetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Optional connector registry override (primarily for tests); Cloudflare and Docker servers share the universal registry. */
  connectorRegistry?: ConnectorRegistry;
  /** The only persistence dependency exposed to application code. */
  storage: StorageAdapter;
  enqueuePosterRender?: (input: PosterRenderRequest) => ReturnType<typeof requestPosterRender>;
  connectPosterRenderEvents?: (request: Request, workspace: string) => Response | Promise<Response>;
  EDGE_EVER_AUTH_USERNAME?: string;
  EDGE_EVER_RUNTIME?: string;
  /** Disabled unless the complete personal-site pilot configuration is provided. */
  EDGE_EVER_HUB_DOORBELL_ENABLED?: string;
  EDGE_EVER_HUB_DOORBELL_ORIGIN?: string;
  EDGE_EVER_HUB_DOORBELL_MEMO_ID?: string;
  EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID?: string;
  EDGE_EVER_HUB_DOORBELL_URL?: string;
  EDGE_EVER_HUB_DOORBELL_SECRET?: string;
  /** Optional per-agent personal-hub routes (JSON). Unset keeps the Grok-only pilot. */
  EDGE_EVER_HUB_DOORBELL_REGISTRY?: string;
  EDGE_EVER_HUB_DOORBELL_RING_TESTS?: string;
  EDGE_EVER_CONTAINER_IMAGE?: string;
  EDGE_EVER_DEPLOYMENT_TRIGGER?: string;
  EDGE_EVER_DEPLOYMENT_METHOD?: string;
  EDGE_EVER_BUILD_CREATED_AT?: string;
  EDGE_EVER_BUILD_TRIGGER?: string;
  EDGE_EVER_BUILD_METHOD?: string;
  /** Creation time of the active deployment version, supplied by a runtime adapter. */
  deploymentVersionCreatedAt?: string;
  EDGE_EVER_AUTH_PASSWORD?: string;
  EDGE_EVER_AUTH_PASSWORD_HASH?: string;
  EDGE_EVER_AUTH_PASSWORD_FALLBACK?: string;
  EDGE_EVER_SESSION_TTL_DAYS?: string;
  EDGE_EVER_AUTH_LOGIN_WINDOW_SECONDS?: string;
  EDGE_EVER_AUTH_LOGIN_USERNAME_MAX_ATTEMPTS?: string;
  EDGE_EVER_AUTH_LOGIN_USERNAME_COOLDOWN_SECONDS?: string;
  EDGE_EVER_AUTH_LOGIN_IP_MAX_ATTEMPTS?: string;
  EDGE_EVER_AUTH_LOGIN_IP_COOLDOWN_SECONDS?: string;
  EDGE_EVER_R2_BUCKET_NAME?: string;
  /** Legacy decryption fallback; new credentials use auth-derived keys. */
  EDGE_EVER_STORAGE_ENCRYPTION_KEY?: string;
  EDGE_EVER_CREDENTIALS_ENCRYPTION_KEY?: string;
  EDGE_EVER_CREDENTIALS_ENCRYPTION_KEY_PREVIOUS?: string;
  EDGE_EVER_DEMO_MODE?: string;
  EDGE_EVER_DEMO_RESET_CRON?: string;
  EDGE_EVER_LOCAL_DEMO_SEED?: string;
  EDGE_EVER_ALLOW_UNAUTHENTICATED?: string;
  /** Required exact HTTPS origin and narrow enrollment; default is no WorkItem approval routes. */
  EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN?: string;
  EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT?: string;
  /** Opt-in native queue, mutually exclusive with the fixed pilot enrollment. */
  EDGE_EVER_WORK_ITEM_NATIVE_LANE?: string;
  /** HTTPS URL of the signed community registry. Unset disables the catalog. */
  EDGE_EVER_COMMUNITY_REGISTRY_URL?: string;
  /** Extra exact redirect URIs (comma-separated) that OAuth clients may register for MCP. */
  EDGE_EVER_OAUTH_REDIRECT_URIS?: string;
};

export type WorkerBindings = Omit<
  Bindings,
  "storage" | "publicNetworkFetch" | "connectorRegistry" | "deploymentVersionCreatedAt"
  | "enqueuePosterRender" | "connectPosterRenderEvents"
> & CloudflareStorageBindings & {
  ASSETS: Fetcher;
  CF_VERSION_METADATA?: { timestamp?: string };
  POSTER_RENDER_EVENTS?: DurableObjectNamespace;
};

export type AuthContext = {
  kind: "user" | "agent";
  actorType: "user" | "agent";
  actorId: string | null;
  username: string;
  displayName: string | null;
  scopes: string[];
  workspaceId: string;
  role: "owner" | "member";
  sessionId?: string;
  tokenId?: string;
  /**
   * Per-notebook grants from the API token. `null` for interactive sessions
   * and unrestricted tokens; resolved to effective notebook ids per request
   * through `resolveNotebookAccess`.
   */
  notebookAccess?: TokenNotebookAccess[] | null;
  /** The single access level applied to the whole notebook whitelist. */
  notebookAccessLevel?: TokenNotebookAccessLevel;
  /** The request calls tools, so an agent acts, also when it uses a person's sign-in. */
  viaTool?: true;
  /** Recovery-code session that must rebind TOTP before any other access. */
  mfaRestricted?: boolean;
};

export type AuditActor = {
  actorType: "user" | "agent";
  actorId: string | null;
  /** No person decides about this write: an agent's tool call, or work that runs by itself. */
  viaTool?: true;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    workItemDeviceBody?: string;
    auth: AuthContext;
  };
};

export type AppContext = Context<AppEnv>;
