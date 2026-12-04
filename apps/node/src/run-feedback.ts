import { readFileSync, renameSync, writeFileSync } from "node:fs";

export type ConnectionPhase = "connecting" | "connected" | "reconnecting" | "stopped";
export interface RuntimeStatus { pid: number; phase: ConnectionPhase }

export function foregroundGuidance(version: string, nodeId: string): string {
  return `Agent Device Cloud ${version} · 设备 ${nodeId}
正在前台运行，连接服务器中…
关闭此窗口或按 Ctrl+C 会停止连接，设备将离线。
需要后台运行：按 Ctrl+C 停止后，执行 adc-node start。
查看状态：adc-node status    查看日志：adc-node logs\n`;
}

export function backgroundGuidance(connected: boolean): string {
  return `后台已启动${connected ? "，设备已连接。" : "，正在连接服务器；联网后会自动重连。"}
可以关闭此终端窗口，连接会继续在后台运行。
登录 Windows 后自动启动；电脑关机、注销或休眠期间设备无法响应。
查看状态：adc-node status    查看日志：adc-node logs
停止后台：adc-node stop      重启后台：adc-node restart`;
}

export function readRuntimeStatus(path: string): RuntimeStatus | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as RuntimeStatus;
    if (!Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      !["connecting", "connected", "reconnecting", "stopped"].includes(value.phase) ||
      value.phase === "stopped") return;
    process.kill(value.pid, 0);
    return value;
  } catch {
    return;
  }
}

export function runtimeFeedback(statusPath: string | undefined, foreground: boolean) {
  let lastPhase: ConnectionPhase | undefined;
  return (phase: ConnectionPhase) => {
    if (phase === lastPhase) return;
    lastPhase = phase;
    if (statusPath) {
      const temporary = `${statusPath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ pid: process.pid, phase }), { mode: 0o600 });
      renameSync(temporary, statusPath);
    }
    if (foreground && phase !== "connecting") {
      console.log(phase === "connected" ? "设备已连接，正在等待任务。" :
        phase === "reconnecting" ? "连接暂时不可用，正在自动重连；详细原因见下方日志。" :
          "前台运行已停止。需要继续保持在线，请执行 adc-node start。");
    }
  };
}
