// npm and direct Node entry points must not bypass the shell checks.
if (process.platform !== "linux" || process.geteuid?.() !== 0) {
    console.error("DG 需要 Linux root 權限。請使用 sudo ./agent.sh 或 sudo ./start.sh。");
    process.exit(1);
}
