import { withDelegatedRoot } from "./delegated-root.js";
import { runTrial } from "../src/core/cgroupV2Trial.js";

const [unit, percent, weight] = process.argv.slice(2);
withDelegatedRoot(unit, async info =>
    percent === undefined ? info : runTrial(info.root, Number(percent), Number(weight))
).then(({ result, ...restoration }) => {
    console.log(JSON.stringify({ ...result, ...restoration }));
}).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
