import { test } from "node:test";
import assert from "node:assert/strict";
import { arms, sequence, verify, parseChoice } from "../bench/decision-policy.mjs";

test("six rounds use all permutations, each strategy appears twice in each position", () => {
    for (let i=0; i<3; i++) {
        const orders = Array.from({ length: 6 }, (_, r) => sequence(r, i));
        assert.equal(new Set(orders.map(o=>o.join())).size, 6);
        for (const arm of arms) for (let pos=0; pos<3; pos++)
            assert.equal(orders.filter(row=>row[pos] === arm).length, 2);
    }
});

test("only a complete team and a terminal allowlisted recommendation are accepted", () => {
    for (const name of ["default", "sched_ext"]) {
        const summary = "report\nCHOICE="+name;
        assert.equal(parseChoice({summary}), name);
        assert.throws(()=>parseChoice({summary, partial:true}));
    }
    for (const summary of ["", "CHOICE=other", "CHOICE=sched_ext --flag", "CHOICE=default\nignored"])
        assert.throws(()=>parseChoice({summary}));
});

const base = { scenario: "mixed", checksum: 9, samples: 600, workers: 12,
    elapsedMs: 100, workMs: 80, timerP99Ms: 10 };
test("tail regression overrides faster throughput, thresholds are strict", () => {
    assert.equal(verify(base, {...base, elapsedMs: 90, timerP99Ms: 13}).regression, true);
    assert.equal(verify(base, {...base, elapsedMs: 110, timerP99Ms: 12}).regression, false);
    assert.equal(verify(base, {...base, elapsedMs: 111}).regression, true);
    const cpu = {...base, samples: 0, timerP99Ms: null};
    assert.equal(verify(cpu,cpu).tailRatio, null);
});
test("a mismatched workload or invalid observation cannot earn a score", () => {
    for (const change of [{checksum: 8}, {samples: 0}, {scenario: "cpu"}, {workers: 1},
        {elapsedMs: NaN}, {workMs: 0}, {timerP99Ms: null}])
        assert.throws(()=>verify(base,{...base,...change}));
});
