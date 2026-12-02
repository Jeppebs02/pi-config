// Child for limiter.test.ts. Mode "claim": hold the scanner claim for <holdMs>, recording the window.
// Mode "grant": take <n> grants, recording grant times. Prints JSON.
import { SharedLimiter } from "../src/limiter.ts";

const [dir, rps, mode, arg] = process.argv.slice(2);
const lim = new SharedLimiter({ dir, rps: Number(rps), maxWaitMs: 20000 });
if (mode === "claim") {
  const start = Date.now();
  const token = await lim.beginExclusive();
  const claimedAt = Date.now();
  await new Promise((r) => setTimeout(r, Number(arg)));
  const hb = await lim.heartbeat(token);
  await lim.endExclusive(token);
  console.log(JSON.stringify({ start: claimedAt, end: Date.now(), beganAt: start, heartbeatOk: hb }));
} else {
  const stamps: number[] = [];
  for (let i = 0; i < Number(arg); i++) {
    const ids = await lim.take(1);
    stamps.push(Date.now());
    await lim.leave(ids);
  }
  console.log(JSON.stringify(stamps));
}
