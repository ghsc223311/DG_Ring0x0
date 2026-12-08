import { createServer } from "node:net";

export async function acquireCpuOperationLock() {
    const lock = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
        lock.once("error", reject);
        lock.listen("\0dg-ring0x0-sched-ext-trial", resolve);
    });
    return lock;
}
