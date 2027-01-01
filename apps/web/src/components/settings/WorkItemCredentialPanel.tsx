import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ApiToken } from "@edgeever/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";

const roles = { executor: "workitem:pilot", observer: "workitem:status", nativeOnce: "workitem:hermes-native" } as const;
type CredentialRole = keyof typeof roles;
const credentialLifetimeMs = 30 * 60_000;

export const getWorkItemCredentialRole = (scopes: readonly string[]): CredentialRole | null => {
  if (scopes.length !== 1) return null;
  if (scopes[0] === roles.executor) return "executor";
  if (scopes[0] === roles.observer) return "observer";
  if (scopes[0] === roles.nativeOnce) return "nativeOnce";
  return null;
};

type IssuedCredential = {
  id: string;
  value: string;
  expiresAt: string;
  role: CredentialRole;
};

const IssuanceDialog = ({ onClose, onRefresh }: { onClose: () => void; onRefresh: () => void }) => {
  const { t } = useTranslation();
  const [label, setLabel] = useState("");
  const [role, setRole] = useState<CredentialRole | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [issued, setIssued] = useState<IssuedCredential | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copyState, setCopyState] = useState<"copied" | "failed" | null>(null);
  const submitting = useRef(false);
  const finished = useRef(false);

  useEffect(() => {
    // Do not restore a one-time display via back/forward cache.
    const clearOnPageHide = () => {
      finished.current = true;
      setIssued(null);
      onClose();
    };
    window.addEventListener("pagehide", clearOnPageHide);
    return () => window.removeEventListener("pagehide", clearOnPageHide);
  }, [onClose]);

  useEffect(() => {
    if (!issued) return;
    const timer = window.setTimeout(onClose, Math.max(0, Date.parse(issued.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [issued, onClose]);

  const issue = async (event: FormEvent) => {
    event.preventDefault();
    if (!role || !label.trim() || label.trim().length > 80 || submitting.current || finished.current) return;
    submitting.current = true;
    setPending(true);
    try {
      const expiry = new Date(Date.now() + credentialLifetimeMs).toISOString();
      // Keep the one-time response out of caches, storage, logs and MCP config.
      const { apiToken, token } = await api.createApiToken({
        name: label.trim(),
        scopes: [roles[role]],
        expiresAt: expiry,
        notebookAccess: [],
      });
      if (finished.current) return;
      finished.current = true;
      if (!token || !apiToken.id || apiToken.token !== null || apiToken.expiresAt !== expiry
          || Date.parse(expiry) <= Date.now() || getWorkItemCredentialRole(apiToken.scopes) !== role
          || apiToken.isRevoked || !Array.isArray(apiToken.notebookAccess) || apiToken.notebookAccess.length !== 0) {
        setFailed(true);
        return;
      }
      setIssued({ id: apiToken.id, expiresAt: expiry, value: token, role });
    } catch {
      // A lost response may have committed issuance. Never retry automatically.
      finished.current = true;
      setFailed(true);
    } finally {
      submitting.current = false;
      setPending(false);
      onRefresh();
    }
  };

  const copy = async () => {
    if (!issued || Date.now() >= Date.parse(issued.expiresAt)) return;
    try {
      await navigator.clipboard.writeText(issued.value);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <DialogContent
      className="w-[calc(100%-2rem)] max-w-md gap-4 p-4 sm:p-6"
      showCloseButton={!pending}
      onEscapeKeyDown={(event) => { if (pending) event.preventDefault(); }}
      onInteractOutside={(event) => event.preventDefault()}
    >
      <DialogHeader>
        <DialogTitle>{t("workItemCredentials.issueTitle")}</DialogTitle>
        <DialogDescription>{t(issued ? "workItemCredentials.oneTime" : "workItemCredentials.issueDescription")}</DialogDescription>
      </DialogHeader>
      {issued ? (
        <div className="grid min-w-0 gap-3 text-xs">
          <dl className="grid gap-1">
            <div><dt className="inline">{t("workItemCredentials.role")} </dt><dd className="inline">{t(`workItemCredentials.${issued.role}`)}</dd></div>
            <div><dt className="inline">{t("workItemCredentials.id")} </dt><dd className="inline break-all font-mono">{issued.id}</dd></div>
            <div><dt className="sr-only">{t("workItemCredentials.expiryLabel")}</dt><dd>{t("workItemCredentials.expiry", { time: formatDateTime(issued.expiresAt) })}</dd></div>
          </dl>
          {revealed && <code className="select-all break-all rounded-md border border-slate-200 p-2">{issued.value}</code>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setRevealed((before) => !before)}>
              {t(revealed ? "workItemCredentials.hide" : "workItemCredentials.reveal")}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>{t("mcp.copyToken")}</Button>
            <Button type="button" size="sm" variant="solid" onClick={onClose}>{t("common.close")}</Button>
          </div>
          {copyState && <p role="status">{t(copyState === "copied" ? "common.copied" : "workItemCredentials.copyFailed")}</p>}
        </div>
      ) : failed ? (
        <div className="grid gap-3">
          <p role="alert" className="text-xs text-red-700">{t("workItemCredentials.issueFailed")}</p>
          <Button className="justify-self-end" type="button" size="sm" onClick={onClose}>{t("common.close")}</Button>
        </div>
      ) : (
        <form className="grid min-w-0 gap-3" onSubmit={(event) => void issue(event)}>
          <label className="grid gap-1.5 text-xs">
            {t("workItemCredentials.label")}
            <Input value={label} maxLength={80} required autoComplete="off" onChange={(event) => setLabel(event.target.value)} disabled={pending} />
          </label>
          <fieldset className="grid gap-2 text-xs" disabled={pending}>
            <legend className="mb-1">{t("workItemCredentials.role")}</legend>
            {(Object.keys(roles) as CredentialRole[]).map((option) => (
              <label key={option} className="flex items-center gap-2">
                <input type="radio" name="workitem-role" checked={role === option} onChange={() => setRole(option)} required />
                {t(`workItemCredentials.${option}`)}
              </label>
            ))}
          </fieldset>
          <Button className="justify-self-end" type="submit" size="sm" variant="solid" disabled={pending || !role || !label.trim()}>
            {t(pending ? "workItemCredentials.issuing" : "workItemCredentials.issue")}
          </Button>
        </form>
      )}
    </DialogContent>
  );
};

export const WorkItemCredentialPanel = ({
  tokens,
  readOnly,
  canIssue,
  onRefresh,
  onRevoke,
}: {
  tokens: ApiToken[];
  readOnly: boolean;
  canIssue: boolean;
  onRefresh: () => void;
  onRevoke: (token: ApiToken) => void;
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // The action remains server-authorized even if the local role changes in another tab.
  const allowIssuance = !readOnly && canIssue && typeof window !== "undefined" && window.isSecureContext;

  return (
    <section className="grid gap-3 rounded-lg border border-slate-200 p-3 sm:p-3.5" aria-labelledby="workitem-credentials-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 id="workitem-credentials-title" className="text-sm font-medium">{t("workItemCredentials.title")}</h3>
          <p className="mt-1 text-xs text-slate-500">{t("workItemCredentials.description")}</p>
        </div>
        <Dialog open={allowIssuance && open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button type="button" size="sm" variant="outline" disabled={!allowIssuance}>{t("workItemCredentials.open")}</Button></DialogTrigger>
          {allowIssuance && open && (
            <IssuanceDialog
              onClose={close}
              onRefresh={onRefresh}
            />
          )}
        </Dialog>
      </div>
      {!readOnly && canIssue && !allowIssuance && <p className="text-xs text-slate-500">{t("workItemCredentials.secureContext")}</p>}
      {tokens.length > 0 && (
        <ul className="grid gap-2">
          {tokens.map((token) => {
            const role = getWorkItemCredentialRole(token.scopes);
            if (!role) return null;
            return (
              <li key={token.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2 text-xs">
                <div className="min-w-0">
                  <p className="break-words">{token.name} · {t(`workItemCredentials.${role}`)}</p>
                  <p className="break-all font-mono text-slate-500">{token.id}</p>
                  {token.expiresAt && <p className="text-slate-500">{t("workItemCredentials.expiry", { time: formatDateTime(token.expiresAt) })}</p>}
                </div>
                <Button type="button" size="sm" variant="outline" disabled={readOnly || token.isRevoked} onClick={() => onRevoke(token)}>
                  {t(token.isRevoked ? "workItemCredentials.revoked" : "workItemCredentials.revoke")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
