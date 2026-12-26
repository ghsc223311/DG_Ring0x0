import { withDelegatedRoot } from "../scripts/delegated-root.ts";
import { runSuite } from "./group-trials.mjs";

const [unit, count, out] = process.argv.slice(2);
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
const rounds = Number(count);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 30) throw Error("Invalid round count");
const { result } = await withDelegatedRoot(unit, info => runSuite(info.root, "v2", rounds, out, stop.signal));
console.log(JSON.stringify(result));
