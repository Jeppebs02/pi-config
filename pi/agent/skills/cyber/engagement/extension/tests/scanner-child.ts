// Child for limiter.test.ts and hardening.test.ts. Mode "claim": hold the scanner claim for <holdMs>,
// recording the window. Mode "grant": take <n> grants and print the limiter's own grant times (onGrant).
import { SharedLimiter } from "../src/limiter.ts";

const [dir, rps, mode, arg] = process.argv.slice(2);
const grants: number[] = [];
const lim = new SharedLimiter({ dir, rps: Number(rps), maxWaitMs: 20000, onGrant: (t) => grants.push(t) });
if (mode === "claim") {
  const start = Date.now();
  const token = await lim.beginExclusive();
  const claimedAt = Date.now();
  await new Promise((r) => setTimeout(r, Number(arg)));
  const hb = await lim.heartbeat(token);
  await lim.endExclusive(token);
  console.log(JSON.stringify({ start: claimedAt, end: Date.now(), beganAt: start, heartbeatOk: hb }));
} else {
  for (let i = 0; i < Number(arg); i++) {
    const ids = await lim.take(1);
    await lim.leave(ids);
  }
  console.log(JSON.stringify(grants));
}
