import { legacyTaskStatusToRunStatus, type RunStatus } from "./task-run.ts";
import type { ApiImageModel, GenerationMode, TeamImageModel, WebProvider } from "../types.ts";

const taskRatios: readonly string[] = ["auto", "1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9"];

export function taskRatioOptions(current?: string): readonly string[] {
  // Keep a saved ratio from the command API (e.g. 4:5) visible until the user changes it.
  return current && /^\d+:\d+$/.test(current) && !taskRatios.includes(current)
    ? [...taskRatios, current]
    : taskRatios;
}

export type GenerationProvider = "gpt_web" | "team_cloud" | "api";
export type GptWebLocation = "local" | "team";
export const webLabels = {chatgpt: "GPT", gemini: "Gemini", jimeng: "即梦", midjourney: "Midjourney"} as const;
export const webProviders = Object.keys(webLabels) as WebProvider[];

export function asWebProvider(value: unknown): WebProvider {
  if (value == null || value === "browser") return "chatgpt";
  if (webProviders.includes(value as WebProvider)) return value as WebProvider;
  throw new Error("不支持的 Web-img 平台");
}

export function webProviderFor(mode: GenerationMode, saved?: WebProvider): WebProvider {
  return mode === "team_web" ? asWebProvider(saved) : generationProvider(mode) === "gpt_web" ? asWebProvider(mode) : "chatgpt";
}

export function normalizeTaskGenerationMode(mode: GenerationMode, isUpscale: boolean): GenerationMode {
  return isUpscale && ["gemini", "jimeng", "midjourney"].includes(mode) ? "browser" : mode;
}

export function generationProvider(mode: GenerationMode): GenerationProvider {
  if (mode === "browser" || mode === "team_web" || webProviders.includes(mode as WebProvider)) return "gpt_web";
  return mode === "team" ? "team_cloud" : "api";
}

export function gptWebLocation(mode: GenerationMode): GptWebLocation {
  return mode === "team_web" ? "team" : "local";
}

export function generationModeForProvider(provider: GenerationProvider, location: GptWebLocation = "local", platform: WebProvider = "chatgpt"): GenerationMode {
  if (provider === "gpt_web") return location === "team" ? "team_web" : platform === "chatgpt" ? "browser" : platform;
  return provider === "team_cloud" ? "team" : "api";
}

export function generationModelLabel(mode: GenerationMode, teamImageModel: TeamImageModel, apiImageModel: ApiImageModel = "gpt-image-2"): string {
  if (mode === "api") return apiImageModel;
  if (mode === "team") return teamImageModel === "sunburst" ? "Sunburst" : "Flare";
  return mode === "browser" || mode === "team_web" ? "ChatGPT Image" : webLabels[mode] + " Image";
}

const runStatusLabels: Record<RunStatus, string> = {
  queued: "排队中",
  preparing: "准备执行环境",
  uploading: "上传参考图",
  sending: "发送任务",
  submitted: "等待执行机接单",
  generating: "正在生成",
  needs_action: "等待手动处理",
  delivering: "正在写回",
  completed: "已完成",
  failed: "运行失败",
  canceled: "已取消"
};

export function taskRunStatus(task: { status: string; runtimeStatus?: RunStatus }): RunStatus | undefined {
  if (task.status === "idle") return undefined;
  if (task.runtimeStatus) return task.runtimeStatus;
  return legacyTaskStatusToRunStatus(task.status as Parameters<typeof legacyTaskStatusToRunStatus>[0]);
}

export function taskStatusLabel(task: { status: string; runtimeStatus?: RunStatus; statusDetail?: string }): string {
  const status = taskRunStatus(task);
  if (!status) return "尚未运行";
  const detail = task.statusDetail || "";
  if (status === "submitted" && /上线|在线/.test(detail)) return "等待上线";
  if (status === "submitted" && /忙/.test(detail)) return "执行机忙";
  if ((status === "generating" || status === "submitted") && /回传|写回/.test(detail)) return "正在写回";
  return runStatusLabels[status];
}

export const isActiveTaskRun = (task: { status: string; runtimeStatus?: RunStatus }): boolean => {
  const status = taskRunStatus(task);
  return Boolean(status && !["completed", "failed", "canceled"].includes(status));
};

export function taskCardDetail(task: { statusDetail?: string }): string | undefined {
  // Old Gemini runs can still carry the retired download prompt.
  if (task.statusDetail === "已回传预览，点击「取原图」重试完整尺寸下载") return undefined;
  return task.statusDetail;
}

export function taskDetailTone(task:{status:string;runtimeStatus?:RunStatus},configurationError=''): 'is-error'|'is-success'|'is-progress'|'is-neutral' {
  if(configurationError)return 'is-error';
  const status=taskRunStatus(task);
  if(status==='completed')return 'is-success';
  if(status==='failed'||status==='needs_action')return 'is-error';
  return isActiveTaskRun(task)?'is-progress':'is-neutral';
}

export function upscaleTileState(tile:{resultAssetId?:string},child?:{status:string;runtimeStatus?:RunStatus}):'generating'|'completed'|'failed' {
  const status=child?taskRunStatus(child):undefined;
  if(status==='failed'||status==='canceled'||status==='needs_action')return 'failed';
  if(tile.resultAssetId)return 'completed';
  return 'generating';
}
