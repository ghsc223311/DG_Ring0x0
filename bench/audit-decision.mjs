import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { median } from "./decision-policy.mjs";

export function audit(dir) {
    const events = readFileSync(dir + "/events.jsonl","utf8").trim().split("\n").map(s=>JSON.parse(s));
    const {rounds, scheduler, initial} = events[0];
    assert.equal(events.at(-1).event, "completed");
    assert.equal(initial.state, "disabled");
    assert.equal(events.at(-1).final.state, "disabled");
    let seq = BigInt(initial.enableSeq);
    const rows = events.filter(e=>e.event==="sample");
    assert.equal(rows.length, 3*(4+rounds*3));
    for (const row of rows) {
        assert.equal(row.before.state, "disabled");
        assert.equal(BigInt(row.before.enableSeq),seq);
        if (row.mode === "sched_ext") {
            seq++;
            assert.equal(row.active.scheduler,scheduler);
            assert.equal(row.active.state,"enabled");
            assert.equal(row.active.switchAll,true);
            assert.equal(BigInt(row.active.enableSeq),seq);
        } else {
            assert.equal(row.mode,"default");
            assert.equal(row.active,null);
        }
        assert.equal(row.after.state,"disabled");
        assert.equal(BigInt(row.after.enableSeq),seq);
    }
    assert.equal(BigInt(events.at(-1).final.enableSeq),seq);
    const lines = ["# 決策與回滾核對", "", "共 "+rows.length+" 次執行，其中 "+String(seq-BigInt(initial.enableSeq))+" 次載入 SCX。啟用序號連續，SCX 身分及全量切換均符合，所有結束狀態均為 disabled。", "",
        "## 累計成本（秒）", "", "三種策略均計入執行、程序啟停及狀態檢查。Agent 總計另加四次試跑和一輪多 Agent 推理，不含其他兩組對照執行時間。", "",
        "| 場景 | 預設 | 固定 SCX | 自選執行 | 試跑 | 推理 | Agent 總計 |", "|---|---:|---:|---:|---:|---:|---:|"];
    const details = [];
    for (const scenario of ["cpu","wakeup","mixed"]) {
        const log = events.filter(e=>e.scenario===scenario);
        const [choice] = log.filter(e=>e.event==="choice");
        const roles = log.filter(e=>e.event==="agent_completed").map(e=>e.role).sort();
        assert.deepEqual(roles,["cpu","memory","network","security"]);
        const all = rows.filter(e=>e.scenario===scenario);
        assert.equal(new Set(all.map(e=>e.checksum)).size,1);
        const scored = all.filter(e=>e.phase==="score");
        const total = arm => scored.filter(e=>e.arm===arm).reduce((s,e)=>s+e.cycleMs,0);
        const costs = [total("default"),total("fixed"),total("agent"),choice.probeMs,choice.modelMs,
            total("agent")+choice.probeMs+choice.modelMs];
        lines.push("| "+scenario+" | "+costs.map(ms=>(ms/1000).toFixed(2)).join(" | ")+" |");
        details.push("## "+scenario+"（ms）", "", "| 輪次 | 預設 | 固定 SCX | 自選 | 自選模式 | 預設 P99 | 固定 P99 | 自選 P99 |",
            "|---|---:|---:|---:|---|---:|---:|---:|");
        let mode = choice.mode;
        for (let i=1;i<=rounds;i++) {
            const group = scored.filter(e=>e.round===i);
            assert.equal(group.length,3);
            const {default:b,fixed:f,agent:a}=Object.fromEntries(group.map(r=>[r.arm,r]));
            assert.equal(b.mode,"default");
            assert.equal(f.mode,"sched_ext");
            assert.equal(a.mode,mode);
            const latency = r=>r.timerP99Ms?.toFixed(2) ?? "—";
            details.push("| "+[i,...[b,f,a].map(r=>r.elapsedMs.toFixed(2)),mode,...[b,f,a].map(latency)].join(" | ")+" |");
            if (mode==="sched_ext" && (a.elapsedMs>b.elapsedMs*1.1 || (b.samples && a.timerP99Ms>b.timerP99Ms*1.2))) {
                assert.ok(log.some(e=>e.event==="fallback" && e.round===i));
                mode="default";
            }
        }
        const identical = scored.filter(r=>r.arm==="agent").map(a=>{
            const other=scored.find(r=>r.arm!=="agent" && r.round===a.round && r.mode===a.mode);
            return Math.abs(a.elapsedMs/other.elapsedMs-1)*100;
        });
        details.push("", "同輪自選與相同調度器對照組的絕對耗時差比例中位數 "+median(identical).toFixed(2)+"%，最大 "+Math.max(...identical).toFixed(2)+"%。", "");
    }
    writeFileSync(dir+"/audit.md",[...lines,"",...details].join("\n"));
    const keys=["scenario","phase","round","arm","mode","elapsedMs","cycleMs","cpuMs","workMs","samples","timerP50Ms","timerP99Ms","checksum"];
    writeFileSync(dir+"/samples.csv",[keys.join(","), ...rows.map(r=>keys.map(k=>r[k]).join(","))].join("\n")+"\n");
    console.log(lines.join("\n"));
}
