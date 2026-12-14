import type { AuthSession } from "@edgeever/shared";

// A fixed browser entry for external links. The existing API page still
// enforces the exact workspace owner and browser session on every request.
const entry = "work-item-approval";
export const WORK_ITEM_APPROVAL_BROWSER_ENTRY = `/?open=${entry}`;

export const isWorkItemApprovalBrowserEntry = (
  location: Pick<Location, "pathname" | "search">,
  isDesktop: boolean,
): boolean => {
  if (isDesktop || location.pathname !== "/") return false;
  const entries = new URLSearchParams(location.search).getAll("open");
  return entries.length === 1 && entries[0] === entry;
};

export const getWorkItemApprovalBrowserTarget = (
  location: Pick<Location, "pathname" | "search">,
  session: AuthSession | undefined,
  isDesktop: boolean,
): string | null => {
  if (!isWorkItemApprovalBrowserEntry(location, isDesktop) || !session?.authRequired ||
      !session.authenticated || !session.user || session.demoMode || session.mfaRebindRequired) return null;

  return "/api/v1/work-item-approvals/lane";
};
