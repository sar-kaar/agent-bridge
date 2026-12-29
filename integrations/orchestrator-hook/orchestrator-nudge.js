// OpenCode / Kilo plugin: once per request, after 12 direct tool calls with nothing delegated, adds a reminder to the tool result.
const LIMIT = 12;
const TEXT = `\n\n[Orchestrator check: ${LIMIT} direct tool calls in this request and nothing delegated. If a bulk, long or mechanical part is left (big text, many items, script, tests, docs, research), send it now with the orchestrator MCP tool \`delegate\` and carry on meanwhile. If nothing fits, or the data is private, just continue.]`;
export const OrchestratorNudge = async () => {
  if (process.env.AGENT_BRIDGE_NO_ORCHESTRATOR) return {};      // a worker started by the orchestrator
  const count = new Map();
  return {
    "chat.message": async (input) => { count.set(input.sessionID, 0); },
    "tool.execute.after": async (input, output) => {
      const n = count.get(input.sessionID) ?? 0; if (n < 0) return;
      if (/orchestrator/.test(input.tool)) { count.set(input.sessionID, -1); return; }
      if (n + 1 < LIMIT || typeof output?.output !== "string") { count.set(input.sessionID, n + 1); return; }
      count.set(input.sessionID, -1); output.output += TEXT;
    },
  };
};
