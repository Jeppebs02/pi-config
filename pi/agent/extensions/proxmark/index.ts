// Pi extension: `pm3` tool for driving a Proxmark3/5 via the RRG/Iceman client.
// - read-class commands run directly
// - write / emulate / raw / exec commands need an interactive confirm (blocked in -p/JSON mode)
// - bash calls to pm3/proxmark3/pm3run.py are blocked so the gate can't be bypassed
// Runner: ~/.pi/agent/skills/hardware/proxmark/scripts/pm3run.py (override: PM3_RUNNER)
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox"; // older pi versions: "@sinclair/typebox"
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const RUNNER =
  process.env.PM3_RUNNER ??
  join(homedir(), ".pi", "agent", "skills", "hardware", "proxmark", "scripts", "pm3run.py");
const PY = process.env.PM3_PYTHON ?? (process.platform === "win32" ? "python" : "python3");

// matches pm3 / proxmark3(.exe) / pm3-flash* / pm3run.py in command position-ish
const BASH_PM3 = /(^|[\s;&|("'`/\\])(pm3(-[\w-]+)?|proxmark3(\.exe)?|pm3run\.py)(?=$|[\s"'`;&|)])/i;

function runner(args: string[], signal?: AbortSignal): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (code: number | null, extra = "") => {
      if (done) return;
      done = true;
      resolve({ code, out: out + extra });
    };
    const p = spawn(PY, [RUNNER, ...args], { signal, windowsHide: true });
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => finish(-1, `\n[pm3 tool] ${e.message}`));
    p.on("close", (code) => finish(code));
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "pm3",
    label: "Proxmark",
    description:
      "Run ONE RRG/Iceman Proxmark client command on the connected Proxmark3/Proxmark5 " +
      "(e.g. 'hw status', 'hf search', 'lf search', 'hf mf autopwn'). No ';' chaining. " +
      "Write/emulate/raw/script commands require user confirmation. " +
      "Use a larger timeout (300-900s) for nested/hardnested/autopwn.",
    parameters: Type.Object({
      command: Type.String({ description: "Client command, e.g. 'hf 14a info'" }),
      timeout: Type.Optional(Type.Number({ description: "Seconds, default 120, max 1800" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cmd = String(params.command ?? "").trim();
      const cls = (await runner(["--classify", "--", cmd])).out.trim();

      if (!["read", "write", "emulate", "raw", "exec"].includes(cls)) {
        return { content: [{ type: "text", text: cls || "pm3: invalid command" }], details: { cls: "invalid" } };
      }

      const args: string[] = [];
      if (cls !== "read") {
        if (!ctx.hasUI) {
          return {
            content: [{ type: "text", text: `Blocked: '${cmd}' is a ${cls} command and needs interactive confirmation.` }],
            details: { cls, blocked: true },
          };
        }
        const ok = await ctx.ui.confirm(`Proxmark ${cls} command`, `Run this on the device?\n\n  ${cmd}`);
        if (!ok) {
          return {
            content: [{ type: "text", text: `User declined '${cmd}'. Do not retry it; ask how to proceed.` }],
            details: { cls, blocked: true },
          };
        }
        args.push("--allow-write");
      }

      const timeout = Math.max(1, Math.min(Number(params.timeout ?? 120), 1800));
      const r = await runner([...args, "--timeout", String(timeout), "--", cmd], signal);
      return { content: [{ type: "text", text: r.out.trim() || "(no output)" }], details: { cls, exitCode: r.code } };
    },
  });

  // Force all device access through the gated tool (also blocks pm3-flash* from the agent).
  pi.on("tool_call", async (event) => {
    if (isToolCallEventType("bash", event)) {
      const command = String((event.input as { command?: string }).command ?? "");
      if (BASH_PM3.test(command)) {
        return {
          block: true,
          reason: "Proxmark access must go through the `pm3` tool (device lock + write confirmation). Flashing is manual only.",
        };
      }
    }
  });
}
