import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backgroundGuidance, foregroundGuidance, readRuntimeStatus, runtimeFeedback } from "./run-feedback.ts";

describe("connector lifecycle feedback", () => {
  it("explains which command survives closing the terminal without claiming cloud readiness", () => {
    expect(foregroundGuidance("test", "device")).toContain("关闭此窗口或按 Ctrl+C 会停止连接");
    expect(backgroundGuidance(false)).toContain("正在连接服务器");
    expect(backgroundGuidance(false)).not.toContain("设备已连接");
    expect(backgroundGuidance(true)).toContain("设备已连接");
    expect(backgroundGuidance(true)).toContain("可以关闭此终端窗口");
  });

  it("records live readiness and connection transitions, rejects dead and stopped processes", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "adc-feedback-"));
    const file = resolve(directory, "status.json");
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const feedback = runtimeFeedback(file, true);
      feedback("connecting");
      expect(readRuntimeStatus(file)).toEqual({ pid: process.pid, phase: "connecting" });
      expect(output).not.toHaveBeenCalled();
      feedback("connected");
      feedback("connected");
      expect(output).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(file, "utf8")).phase).toBe("connected");
      feedback("reconnecting");
      expect(readRuntimeStatus(file)?.phase).toBe("reconnecting");
      feedback("stopped");
      expect(readRuntimeStatus(file)).toBeUndefined();
      await writeFile(file, JSON.stringify({ pid: 2147483647, phase: "connected" }));
      expect(readRuntimeStatus(file)).toBeUndefined();
      await writeFile(file, '{"pid":');
      expect(readRuntimeStatus(file)).toBeUndefined();
    } finally {
      output.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
