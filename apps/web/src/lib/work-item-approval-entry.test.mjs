import { describe, expect, test } from "bun:test";
import { getWorkItemApprovalBrowserTarget, WORK_ITEM_APPROVAL_BROWSER_ENTRY } from "./work-item-approval-entry.ts";

const location = new URL(WORK_ITEM_APPROVAL_BROWSER_ENTRY, "https://edgeever.example");
const loggedIn = { authRequired: true, authenticated: true, user: { id: "synthetic-owner" }, demoMode: false };

describe("WorkItem approval external browser entry", () => {
  test("lets the ordinary login complete before navigating to the same-origin owner gate", () => {
    expect(getWorkItemApprovalBrowserTarget(location, undefined, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, { ...loggedIn, authenticated: false, user: null }, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, loggedIn, false)).toBe("/api/v1/work-item-approvals/lane");
  });

  test("does not redirect a partial auth session, before MFA rebind, or from the desktop renderer", () => {
    expect(getWorkItemApprovalBrowserTarget(location, { ...loggedIn, user: null }, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, { ...loggedIn, mfaRebindRequired: true }, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, { ...loggedIn, demoMode: true }, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, { ...loggedIn, authRequired: false }, false)).toBeNull();
    expect(getWorkItemApprovalBrowserTarget(location, loggedIn, true)).toBeNull();
  });

  test("allows only the fixed landing marker on the home page and never a caller-supplied URL", () => {
    const check = (pathname, search) => getWorkItemApprovalBrowserTarget({ pathname, search }, loggedIn, false);
    expect(check("/settings", "?open=work-item-approval")).toBeNull();
    expect(check("/", "")).toBeNull();
    expect(check("/", "?open=https://another.example")).toBeNull();
    expect(check("/", "?open=work-item-approval&open=work-item-approval")).toBeNull();
    expect(check("/", "?open=work-item-approval&returnTo=https://another.example")).toBe("/api/v1/work-item-approvals/lane");
  });
});
