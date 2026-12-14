import { JYS_EXACT_AUTHORITY, digestWorkItemBinding } from "./hermes-work-item-continuation.mjs";

const JYS_RUNTIME_SOURCE = "a428f5344f777ccafe389c79d5b09384abef1437";
const narrowCapabilities = new Set(["session:read", "session:approve"]);

// connectionInfo is a trusted host binding authenticated by the operator's local adapter,
// never something inferred from an Agent reply, browser, or WorkItem. The currently installed
// profile-wide interactive ticket must NOT be adapted to this interface.
export function createJysExactApprovalPort(target, connectionInfo, invoke) {
  const hash = digestWorkItemBinding(target);
  if (!hash || target.instructionSha !== hash || typeof invoke !== "function"
      || connectionInfo?.runtimeCommit !== JYS_RUNTIME_SOURCE
      || connectionInfo.profileId !== target.profileId || connectionInfo.sessionId !== target.sessionId
      || connectionInfo.scope !== "one-session" || !Array.isArray(connectionInfo.capabilities)
      || connectionInfo.capabilities.length !== narrowCapabilities.size
      || new Set(connectionInfo.capabilities).size !== narrowCapabilities.size
      || !connectionInfo.capabilities.every(cap => narrowCapabilities.has(cap))) {
    throw new TypeError("A verified scoped JYS session connection is required.");
  }
  const profileId = target.profileId, sessionId = target.sessionId, promptId = target.promptId, generation = target.generation;
  const exact = (binding) => binding?.profileId === profileId && binding.sessionId === sessionId
    && binding.promptId === promptId && binding.generation === generation;

  return {
    async pending(binding) {
      if (!exact(binding)) return null;
      const projection = await invoke("session.resume", {session_id:sessionId,omit_messages:true});
      if (projection?.session_id !== sessionId || projection.stored_session_id !== sessionId
          || projection.messages_omitted !== true || projection.messages?.length !== 0 || projection.running !== true
          || projection.execution_generation !== generation || !Array.isArray(projection.prompts)) return null;
      const matches = projection.prompts.filter(p => p.kind === "approval" && p.prompt_id === promptId
        && p.execution_generation === generation && Array.isArray(p.choices) && p.choices.includes("once"));
      if (matches.length !== 1) return null;
      return {transport:JYS_EXACT_AUTHORITY,state:"waiting_for_approval",kind:"approval",profileId,sessionId,promptId,generation,choices:["once"]};
    },
    async approveOnce(binding) {
      if (!exact(binding)) return {confirmed:false};
      const result = await invoke("approval.respond", {session_id:sessionId,execution_generation:generation,prompt_id:promptId,choice:"once"});
      return result?.status === "resolved" && result.prompt_id === promptId
        ? {confirmed:true,sessionId,promptId,generation} : {confirmed:false};
    },
  };
}
