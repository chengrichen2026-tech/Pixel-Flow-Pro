import { TEAM_TASKBOX_BASE_URL, TEAM_TASKBOX_MEMBER_API_KEY } from "../team-taskbox-config";

type GatewaySettings = { baseUrl: string; memberToken: string };
type GatewayErrorPayload = { error?: string | { message?: string }; message?: string };

export class TeamGatewayUnavailable extends Error {
  constructor(message = "无法连接团队生图服务，请检查网络和服务状态", readonly retryAfterMs = 0) {
    super(message);
  }
}

export async function teamGatewaySettings(): Promise<GatewaySettings> {
  const values = await chrome.storage.local.get("pixelFlowTeamMemberToken");
  const memberToken = typeof values.pixelFlowTeamMemberToken === "string" ? values.pixelFlowTeamMemberToken.trim() : "";
  if (!/^pfm_[A-Za-z0-9_-]{32,64}$/.test(memberToken)) throw new Error("请先在“生图设置”中保存成员令牌");
  return { baseUrl: TEAM_TASKBOX_BASE_URL, memberToken };
}

function gatewayErrorMessage(payload: GatewayErrorPayload) {
  return typeof payload.error === "string" ? payload.error : payload.error?.message || payload.message || "";
}

export async function teamGatewayRequest<T = Record<string, unknown>>(path: string, options: RequestInit = {}): Promise<T> {
  const { baseUrl, memberToken } = await teamGatewaySettings();
  // The upload loop checks the job state before replaying an unconfirmed write.
  const uploadWrite = options.method === "POST" && /\/(input-chunks|submit)$/.test(path);
  for (let attempt = 0; attempt < 7; attempt += 1) {
    let response: Response;
    let payload: T & GatewayErrorPayload;
    try {
      const signal = options.signal ?? AbortSignal.timeout(25_000);
      response = await fetch(`${baseUrl}${path}`, { ...options, signal, headers: { Authorization: `Bearer ${TEAM_TASKBOX_MEMBER_API_KEY}`, "X-Pixel-Member-Token": memberToken, ...(options.headers || {}) } });
      payload = await response.json().catch(error => {
        if (response.ok && response.status !== 204) throw error;
        return {};
      }) as T & GatewayErrorPayload;
    } catch {
      options.signal?.throwIfAborted();
      if (uploadWrite || attempt === 6) throw new TeamGatewayUnavailable();
      await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 1_000 * 2 ** attempt)));
      continue;
    }
    if (response.ok) return payload;
    const payloadMessage = gatewayErrorMessage(payload);
    if (response.status === 429 && /额度/.test(payloadMessage)) throw new Error(payloadMessage);
    if (response.status === 401) throw new Error(payloadMessage || "成员令牌无效、已停用或已重置");
    if (response.status === 429 || [502, 503, 504, 522, 524].includes(response.status)) {
      const retryAfterSeconds = Number(response.headers.get("Retry-After"));
      const retryDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1_000 : Math.min(30_000, 2_000 * 2 ** attempt);
      if (uploadWrite || attempt === 6) {
        const message = response.status === 429 ? "团队生图服务请求过于频繁，自动重试后仍被限流，请稍后再试" : `团队生图服务暂时不可用 (HTTP ${response.status})`;
        throw new TeamGatewayUnavailable(payloadMessage || message, retryDelay);
      }
      await new Promise(resolve => setTimeout(resolve, retryDelay));
      continue;
    }
    throw new Error(payloadMessage || `团队生图网关返回 HTTP ${response.status}`);
  }
  throw new Error("团队生图服务请求失败");
}

export async function cancelTeamGatewayJob(jobId: string): Promise<unknown> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await teamGatewayRequest(`/jobs/${jobId}/cancel`, { method: "POST" });
    } catch (error) {
      if (!(error instanceof TeamGatewayUnavailable) || attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

export async function teamGatewayResultRequest(path: string): Promise<Response> {
  const { baseUrl, memberToken } = await teamGatewaySettings();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, { cache: "no-store", headers: { Authorization: `Bearer ${TEAM_TASKBOX_MEMBER_API_KEY}`, "X-Pixel-Member-Token": memberToken } });
  } catch {
    throw new Error("无法通过团队任务箱下载结果");
  }
  if (!response.ok) {
    const error = new Error(`团队任务箱结果代理返回 HTTP ${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response;
}
