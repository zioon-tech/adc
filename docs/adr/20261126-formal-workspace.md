# 正式 Workspace 授权、会话与设备后端

状态：候选实现，默认关闭。2026-11-26。

Workspace 是独立的人用交互能力。OAuth 必须包含 `adc:workspace`，且用户、client、binding generation 和具体设备/root 与票据一致。动态客户端可申请该 scope，注册不等于授权。已有 `adc:tools` token、Agent credential 和 Owner PAT 不能绕过用户及设备所有者的同意。

```mermaid
sequenceDiagram
  participant Z as Zioon
  participant A as ADC
  participant U as 设备所有者
  participant N as Node
  Z->>A: user-bound OAuth / 请求具体 root
  A-->>U: 独立 Workspace 同意页
  U->>A: 同意模式、终端、期限
  Z->>A: 一次性交换 consent
  A-->>Z: 短期 ticket 与 session
  Z->>A: SDK WebSocket
  A->>N: 绑定 session 的请求
  N-->>Z: 文件结果 / 有序 PTY 输出
```

元数据持久化，ticket 仅存 hash。PostgreSQL advisory lease 保证一个活动 router，第二实例拒绝启动；丢失 lease 关闭当前 router。控制面启动按有效 OAuth binding/root/Node generation 重建 session。退出时先停止 reconciliation、关闭升级连接、释放 lease，随后关闭 store 的连接池。

Node 持有后端会话。浏览器 detach 或云连接中断允许重新附着；撤权、过期和显式关闭终止会话。Node generation 和 PTY backend generation 分开检查，旧引用不能附着新后端。输入不自动重发，输出按序号有界回放，缺失/溢出明确报告。

local-tools 的 ADC PTY 后端默认关闭，仅 loopback，可作为独立最小服务安装启动。macOS 使用真实 PTY 与控制终端。受管 SSH 仅允许预先配置 alias/root、本机凭据和严格 host key 校验；不允许调用者提供任意 URL、端口或远端身份。

文件保存使用 ifMatch/createOnly 原子提交。分块上传逐 offset 确认：单文件 64 MiB、最多 4 份/128 MiB，五分钟过期；关闭/撤权清理暂存，janitor 清理崩溃遗留。提交前目标文件保持原样，权限保持，丢失写响应不自动重放。

SDK 同时提供源码、编译和浏览器入口 `@adc/client/workspace`。macOS 候选安装包已完成真实邮件登录、PKCE、两次同意、文件读写、64 MiB 上传、刷新和撤权。真实 PTY 通过独立集成；Linux/Windows/真实 SSH 和长期慢客户端负载仍需实机验收，构建成功不扩大支持范围。
