import type { Bindings } from "./api-context";
import { managedNativeLane, type NativeLaneIdentity } from "./work-item-approval";
import { WORK_ITEM_NATIVE_SCOPE, WORK_ITEM_STATUS_SCOPE } from "./work-item-status-policy";
import { readNativeDevicePair } from "./work-item-device-auth";

type Db = Bindings["storage"]["db"];
type Pair = { requester_token_id:string; status_token_id:string; revision:string; updated_at:string };
const tokenId = /^tok_[a-z0-9_-]{10,116}$/i;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function readNativePair(db: Db, identity: NativeLaneIdentity) {
  return db.prepare("SELECT requester_token_id,status_token_id,revision,updated_at FROM work_item_native_pairs " +
    "WHERE workspace_id=? AND owner_id=? AND lane_id=?")
    .bind(identity.workspaceId,identity.ownerId,identity.laneId).first<Pair>();
}

export async function loadManagedNativeLane(db: Db, identity: NativeLaneIdentity) {
  const devices = await readNativeDevicePair(db,identity);
  // A revoked daily pairing never silently revives an older test pairing.
  if (devices) return devices.revoked_at===null ? managedNativeLane(identity,devices,true) : null;
  const pair = await readNativePair(db,identity);
  return pair ? managedNativeLane(identity,pair) : null;
}

/** Inputs are public credential IDs for existing short-lived same-workspace roles, never values. */
export function parsePairForm(form: URLSearchParams) {
  const requester = form.get("requester");
  const status = form.get("status");
  const expected = form.get("revision");
  if ([...form.keys()].length !== 3 || !requester || !status || requester === status
      || !tokenId.test(requester) || !tokenId.test(status) || expected === null
      || (expected !== "" && !uuid.test(expected))) return null;
  return {requester,status,expected};
}

export function setNativePair(db: Db, identity: NativeLaneIdentity,
  form: NonNullable<ReturnType<typeof parsePairForm>>, now: string) {
  const {workspaceId,ownerId,laneId}=identity;
  const tokenCheck = "EXISTS (SELECT 1 FROM api_tokens WHERE id=? AND workspace_id=? AND is_revoked=0 " +
    "AND expires_at>? AND token_value IS NULL AND notebook_access_json='[]' AND notebook_access_level IS NULL AND scopes_json=?)";
  return db.prepare("INSERT INTO work_item_native_pairs " +
    "(workspace_id,owner_id,lane_id,revision,requester_token_id,status_token_id,updated_at) " +
    "SELECT ?,?,?,?,?,?,? WHERE " + tokenCheck + " AND " + tokenCheck +
    " AND NOT EXISTS (SELECT 1 FROM work_item_native_device_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=?)" +
    " AND (?='' OR EXISTS (SELECT 1 FROM work_item_native_pairs WHERE workspace_id=? AND owner_id=? AND lane_id=? AND revision=?))" +
    " ON CONFLICT(workspace_id,owner_id,lane_id) DO UPDATE SET revision=excluded.revision," +
    "requester_token_id=excluded.requester_token_id,status_token_id=excluded.status_token_id,updated_at=excluded.updated_at" +
    " WHERE work_item_native_pairs.revision=? RETURNING revision")
    .bind(workspaceId,ownerId,laneId,crypto.randomUUID(),form.requester,form.status,now,
      form.requester,workspaceId,now,JSON.stringify([WORK_ITEM_NATIVE_SCOPE]),
      form.status,workspaceId,now,JSON.stringify([WORK_ITEM_STATUS_SCOPE]),workspaceId,ownerId,laneId,
      form.expected,workspaceId,ownerId,laneId,form.expected,form.expected).first<{revision:string}>();
}
