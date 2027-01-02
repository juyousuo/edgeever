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
  /** Cookout board origin for the personal-hub doorbell fallback. Unset skips the fallback. */
  COOKOUT_URL?: string;
  /** Cookout agent key. Worker secret; unset skips the fallback. */
  COOKOUT_TOKEN?: string;
  /** Cookout channel for doorbell fallback posts. Defaults to hub. */
  COOKOUT_CHANNEL?: string;
  /** Set to "false" to disable cookout fallback after a failed personal doorbell ring. */
  COOKOUT_DOORBELL_FALLBACK_ENABLED?: string;
  /** Optional JSON object mapping hub assignee names to cookout identity names. */
  COOKOUT_IDENTITY_MAP?: string;
  /** Optional hub label used in the cookout fallback sentence. */
  COOKOUT_HUB_LABEL?: string;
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
  /** Optional dedicated origin (e.g. https://user.example.link) for public shares, sites, and forms. */
  EDGE_EVER_PUBLIC_SHARE_ORIGIN?: string;
  /** Set to "false" to disable creating and viewing public shares, notebook sites, and public forms. */
  EDGE_EVER_PUBLIC_SHARING_ENABLED?: string;
  /** Optional HTTPS URL for rendering a "Report abuse" footer link on public pages. */
  EDGE_EVER_PUBLIC_SHARE_REPORT_URL?: string;
  /** Optional instance-wide resource storage quota in bytes. */
  EDGE_EVER_STORAGE_QUOTA_BYTES?: string;
  /** Optional per-file maximum upload size in bytes. */
  EDGE_EVER_MAX_UPLOAD_BYTES?: string;
  /** Optional maximum number of user accounts allowed in this instance. */
  EDGE_EVER_MAX_USERS?: string;
  /** Set to "true" to put the instance into read-only export mode (blocks mutations, allows reads & exports). */
  EDGE_EVER_READ_ONLY?: string;
  /** Set to "false" to disallow configuring external S3/OSS object storage on this instance. */
  EDGE_EVER_ALLOW_EXTERNAL_OBJECT_STORAGE?: string;
  /** Set to "cloud" when running as a managed EdgeEver Cloud workspace. */
  EDGE_EVER_EDITION?: string;
  /** Optional display name for managed cloud deployments (defaults to "EdgeEver Cloud"). */
  EDGE_EVER_CLOUD_NAME?: string;
  /** Optional commercial plan code exposed to authenticated workspace sessions (e.g. "pro", "ultra"). */
  EDGE_EVER_CLOUD_PLAN?: string;
  /** Set to "true" when the managed cloud workspace is currently in a trial period. */
  EDGE_EVER_CLOUD_TRIAL?: string;
  /** Optional ISO-8601 timestamp when the managed cloud trial ends. */
  EDGE_EVER_CLOUD_TRIAL_ENDS_AT?: string;
  /** Optional billing management URL (HTTPS URL or same-origin path like "/_cloud/billing"). */
  EDGE_EVER_CLOUD_BILLING_URL?: string;
  /** Optional active public promotion discount percentage (1-90) for managed cloud workspaces. */
  EDGE_EVER_CLOUD_PROMO_DISCOUNT_PERCENT?: string;
  /** Optional active public promotion campaign key (e.g. "new_year_early_bird", "early_bird", "seasonal"). */
  EDGE_EVER_CLOUD_PROMO_CAMPAIGN?: string;
  /** Optional ISO-8601 timestamp when the active public promotion ends. */
  EDGE_EVER_CLOUD_PROMO_ENDS_AT?: string;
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
  avatarUrl?: string | null;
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
