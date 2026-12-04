import { useEffect, useState } from "react";
import { AuthLayout, type Request } from "./auth-ui.tsx";

export function WorkspaceConsent({ id, request }: { id: string; request: Request }) {
  const [consent, setConsent] = useState<any>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    request(`/api/v1/workspace/consents/${encodeURIComponent(id)}`)
      .then(value => { if (active) setConsent(value); })
      .catch(error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [id, request]);
  async function decide(approve: boolean) {
    if (busy || consent?.state !== "pending") return;
    setBusy(true); setError("");
    try {
      const result = await request(`/api/v1/workspace/consents/${encodeURIComponent(id)}/decision`, {
        method: "POST", body: JSON.stringify({ approve })
      });
      setConsent({ ...consent, state: result.state });
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <AuthLayout wide>
    <h1>允许应用访问设备工作区</h1>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!consent && !error && <p className="description" role="status">正在检查访问请求…</p>}
    {consent?.state === "pending" && <>
      <p className="description">此次授权仅适用于以下设备和目录，有效期 {Math.ceil(consent.ttlSeconds / 60)} 分钟。</p>
      <dl>
        <dt>设备</dt><dd>{consent.nodeLabel || consent.nodeId}</dd>
        <dt>目录</dt><dd>{consent.rootPath || consent.rootId}</dd>
        <dt>文件权限</dt><dd>{consent.mode === "read-write" ? "读取和修改" : "只读"}</dd>
        <dt>终端</dt><dd>{consent.terminal ? "可打开交互终端，使用设备账户执行命令" : "不开启"}</dd>
      </dl>
      <div className="form-actions">
        <button className="secondary" disabled={busy} onClick={() => void decide(false)}>拒绝</button>
        <button className="primary" disabled={busy} onClick={() => void decide(true)}>允许访问</button>
      </div>
    </>}
    {consent && consent.state !== "pending" && <p className="notice" role="status">
      {["approved", "exchanged"].includes(consent.state) ? "已允许。返回 Zioon 继续操作。" : "已拒绝此次访问。"}
    </p>}
  </AuthLayout>;
}
