// agent-bridge live view: mirrors every shell command kilo runs (and its output) into ONE visible terminal window,
// so the user can watch the work live. It only DISPLAYS commands — nothing is executed twice.
// On/off: ~/.config/agent-bridge/terminal.json {"show": true} (same switch as agent-bridge's visible terminals).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const HOME = os.homedir();
const DIR = path.join(HOME, ".cache", "agent-bridge");
const LOG = path.join(DIR, "live.log");
const PIDF = path.join(DIR, "live.pid");
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "execute_command"]);

const enabled = () => {
  if (/^(1|true|yes)$/i.test(process.env.AGENT_BRIDGE_TERMINAL_SHOW || "")) return true;
  try { return !!JSON.parse(fs.readFileSync(path.join(HOME, ".config", "agent-bridge", "terminal.json"), "utf8")).show; } catch { return false; }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function ensureWindow() {
  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(LOG)) fs.writeFileSync(LOG, "");
  let pid = 0; try { pid = Number(fs.readFileSync(PIDF, "utf8")); } catch {}
  if (pid && alive(pid)) return;
  try {
    const p = spawn("konsole", ["--separate", "--nofork", "-p", "tabtitle=agent live", "-e", "tail", "-n", "300", "-F", LOG], { detached: true, stdio: "ignore" });
    p.unref(); fs.writeFileSync(PIDF, String(p.pid));
  } catch {}
}
const C = { dim: "\x1b[2m", cyan: "\x1b[1;36m", green: "\x1b[1;32m", red: "\x1b[1;31m", off: "\x1b[0m" };
const write = (s) => { try { fs.appendFileSync(LOG, s); } catch {} };

export const AgentBridgeLive = async ({ directory }) => ({
  "tool.execute.before": async (input, output) => {
    if (!SHELL_TOOLS.has(input.tool) || !enabled()) return;
    ensureWindow();
    const a = output.args || {};
    const cwd = a.workdir || a.cwd || directory || "";
    const t = new Date().toLocaleTimeString();
    write(`\n${C.dim}── ${t}  ${cwd}${a.description ? "  · " + a.description : ""}${C.off}\n${C.cyan}$ ${a.command ?? JSON.stringify(a)}${C.off}\n`);
  },
  "tool.execute.after": async (input, output) => {
    if (!SHELL_TOOLS.has(input.tool) || !enabled()) return;
    const meta = output.metadata || {};
    let out = String(meta.output ?? output.output ?? "");
    if (out.length > 20000) out = out.slice(0, 20000) + `\n… (${out.length - 20000} more chars)`;
    write(out + (out.endsWith("\n") || !out ? "" : "\n"));
    const code = meta.exit ?? meta.exitCode;
    if (code != null) write(`${code === 0 ? C.green : C.red}[exit ${code}]${C.off}\n`);
  },
});
