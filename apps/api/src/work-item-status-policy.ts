// Deliberately not a default API or OAuth grant. An owner must mint it explicitly.
export const WORK_ITEM_STATUS_SCOPE = "workitem:status";
export const WORK_ITEM_PILOT_SCOPE = "workitem:pilot";
export const WORK_ITEM_NATIVE_SCOPE = "workitem:hermes-native";
export const WORK_ITEM_NATIVE_MODE = "hermes-native-once";
export const WORK_ITEM_NATIVE_LIFETIME_MS = 5 * 60_000;
export const WORK_ITEM_APPROVAL_PATH = "/api/v1/work-item-approvals";
export const WORK_ITEM_STATUS_MAX_LIFETIME_MS = 60 * 60_000;

const workItemId = /^wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const validWorkItemReceiptId = (id: string) => workItemId.test(id);

export const isWorkItemStatusRequest = (method: string, path: string) =>
  method === "GET" && path.startsWith(WORK_ITEM_APPROVAL_PATH + "/") && path.endsWith("/status")
  && validWorkItemReceiptId(path.slice(WORK_ITEM_APPROVAL_PATH.length + 1, -"/status".length));

export const isDedicatedWorkItemScope = (scope: string) =>
  scope === WORK_ITEM_STATUS_SCOPE || scope === WORK_ITEM_PILOT_SCOPE || scope === WORK_ITEM_NATIVE_SCOPE;

const isClaimRequest = (method: string, path: string) =>
  method === "POST" && path.startsWith(WORK_ITEM_APPROVAL_PATH + "/") && path.endsWith("/claim")
  && validWorkItemReceiptId(path.slice(WORK_ITEM_APPROVAL_PATH.length + 1, -"/claim".length));

export const canUseDedicatedWorkItemToken = (scopes: string[], method: string, path: string) => {
  if (scopes.length !== 1) return false;
  if (scopes[0] === WORK_ITEM_STATUS_SCOPE) return isWorkItemStatusRequest(method, path);
  return (scopes[0] === WORK_ITEM_PILOT_SCOPE || scopes[0] === WORK_ITEM_NATIVE_SCOPE)
    && (isWorkItemStatusRequest(method, path) || isClaimRequest(method, path)
      || (method === "POST" && path === WORK_ITEM_APPROVAL_PATH));
};
