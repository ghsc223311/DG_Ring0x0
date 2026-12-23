import { readFileSync, writeFileSync } from "node:fs";
import { arms, median } from "./decision-policy.mjs";
export function summarize(dir) {
    const events = readFileSync(dir + "/events.jsonl","utf8").trim().split("\n").map(s=>JSON.parse(s));
    const meta = events[0];
    const lines = ["# 多 Agent 調度決策測試", "", meta.kernel + " / " + meta.scheduler + " / Node " + meta.node,
        "", "時間單位為 ms，各欄取中位數。工作負載耗時含 Node 啟動，完整週期另含調度器啟停及回復，未含試跑與模型決策。",
        "", "| 場景 | 策略 | 次數 | SCX 次數 | 負載耗時 | 相對預設 | 計時器 P99 | 完整週期 |",
        "|---|---|---:|---:|---:|---:|---:|---:|"];
    const notes = [];
    for (const choice of events.filter(e=>e.event === "choice")) {
        const rows = events.filter(e=>e.event === "sample" && e.phase === "score" && e.scenario === choice.scenario);
        const base = median(rows.filter(r=>r.arm==="default").map(r=>r.elapsedMs));
        for (const arm of arms) {
            const group = rows.filter(r=>r.arm===arm);
            if (group.length !== meta.rounds) throw Error("Incomplete round");
            const mid = k => median(group.map(r=>r[k]));
            lines.push("| "+[choice.scenario, arm, group.length, group.filter(r=>r.active).length, mid("elapsedMs").toFixed(2),
                ((mid("elapsedMs")/base-1)*100).toFixed(2)+"%", group[0].samples ? mid("timerP99Ms").toFixed(2) : "—",
                mid("cycleMs").toFixed(2)].join(" | ")+" |");
        }
        const rollback = events.find(e=>e.event==="fallback" && e.scenario===choice.scenario);
        notes.push("## "+choice.scenario, "", "初選 "+choice.mode+"，試跑 "+(choice.probeMs/1000).toFixed(2)+" 秒，模型決策 "+
            (choice.modelMs/1000).toFixed(2)+" 秒。"+(rollback ? "第 "+rollback.round+" 輪觸發退回預設。" : "未觸發策略降級。"), "", choice.summary, "");
    }
    lines.push("", "每個場景先各試跑兩次，結果只用於決策。評分每輪各跑三個策略，輪替順序。若自選 SCX 耗時高出同輪預設 10% 或計時器 P99 高出 20%，後續輪次退回預設。每次 SCX 執行結束都會卸載並核對核心狀態。", "", ...notes);
    writeFileSync(dir+"/summary.md", lines.join("\n"));
}
