// gateway/context-window.mjs — 统一读取 ZCode 配置里的真实上下文窗口
//
// 数据来源（优先级从高到低）：
//   1. ZCODE_BRIDGE_CONTEXT_WINDOW   手动覆盖（C 方案）
//   2. ~/.zcode/v2/provider_config.json  config.modelConfigRules.providerModelRules[].config.properties.contextWindow
//   3. ~/.zcode/v2/config.json           provider[<id>].models[<model>].limit.context
//   4. 基座默认（未声明时）              DEFAULT_WINDOW
//
// 目的：网关的复用/预算判定与 ZCode 自己一致，避免把 1M 窗口按 200k 算。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_WINDOW = 200000;

const ZCODE_HOME = process.env.ZCODE_HOME || path.join(os.homedir(), '.zcode');
const PROVIDER_CONFIG = process.env.ZCODE_PROVIDER_CONFIG || path.join(ZCODE_HOME, 'v2', 'provider_config.json');
const V2_CONFIG = process.env.ZCODE_V2_CONFIG || path.join(ZCODE_HOME, 'v2', 'config.json');
const CLI_CONFIG = process.env.ZCODE_CONFIG || path.join(ZCODE_HOME, 'cli', 'config.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function parseModelRef(ref) {
  if (typeof ref !== 'string') return null;
  const i = ref.indexOf('/');
  if (i <= 0 || i === ref.length - 1) return null;
  return { providerId: ref.slice(0, i).trim(), modelId: ref.slice(i + 1).trim() };
}

/** 当前默认模型 <providerId>/<modelId>（cli/config.json → model.main） */
export function currentModelRef() {
  const cli = readJson(CLI_CONFIG);
  const raw = cli?.model?.main || cli?.model;
  return parseModelRef(typeof raw === 'string' ? raw : null);
}

/** providerId → providerName（用于日志里显示 ginka/qapi 这类名字） */
export function providerNames() {
  const out = {};
  const pcfg = readJson(PROVIDER_CONFIG);
  const rules = pcfg?.config?.providerConfigRules?.providerRules || [];
  for (const r of rules) {
    if (r?.providerId && r?.providerName) out[r.providerId] = r.providerName;
  }
  const v2 = readJson(V2_CONFIG);
  for (const [id, p] of Object.entries(v2?.provider || {})) {
    if (p?.name && !out[id]) out[id] = p.name;
  }
  return out;
}

/** 从 provider_config.json 的 providerModelRules 读取某 provider+model 的 contextWindow */
function fromProviderModelRules(providerId, modelId) {
  const pcfg = readJson(PROVIDER_CONFIG);
  const rules = pcfg?.config?.modelConfigRules?.providerModelRules || [];
  for (const r of rules) {
    if (r?.providerId !== providerId) continue;
    if (r?.modelId !== modelId) continue;
    const cw = r?.config?.properties?.contextWindow;
    if (Number.isFinite(Number(cw)) && Number(cw) > 0) return Number(cw);
  }
  return null;
}

/** 从 v2/config.json 的 provider[].models[].limit.context 读取 */
function fromV2Config(providerId, modelId) {
  const v2 = readJson(V2_CONFIG);
  const p = v2?.provider?.[providerId];
  const m = p?.models?.[modelId];
  const cw = m?.limit?.context ?? m?.contextWindow;
  if (Number.isFinite(Number(cw)) && Number(cw) > 0) return Number(cw);
  return null;
}

/**
 * 解析当前模型的真实上下文窗口。
 * @returns {{window:number, source:string, providerId:string|null, modelId:string|null, providerName:string|null}}
 */
export function resolveContextWindow(explicit = null) {
  const names = providerNames();
  const ref = currentModelRef();

  const override = explicit ?? (process.env.ZCODE_BRIDGE_CONTEXT_WINDOW ? Number(process.env.ZCODE_BRIDGE_CONTEXT_WINDOW) : null);
  if (Number.isFinite(override) && override > 0) {
    return {
      window: override, source: 'override',
      providerId: ref?.providerId || null, modelId: ref?.modelId || null,
      providerName: ref ? (names[ref.providerId] || ref.providerId) : null,
    };
  }

  if (ref) {
    const fromRules = fromProviderModelRules(ref.providerId, ref.modelId);
    if (fromRules) {
      return { window: fromRules, source: 'provider_config.providerModelRules', providerId: ref.providerId, modelId: ref.modelId, providerName: names[ref.providerId] || ref.providerId };
    }
    const fromV2 = fromV2Config(ref.providerId, ref.modelId);
    if (fromV2) {
      return { window: fromV2, source: 'v2/config.provider.models.limit', providerId: ref.providerId, modelId: ref.modelId, providerName: names[ref.providerId] || ref.providerId };
    }
  }

  return {
    window: DEFAULT_WINDOW, source: 'default(fallback)',
    providerId: ref?.providerId || null, modelId: ref?.modelId || null,
    providerName: ref ? (names[ref.providerId] || ref.providerId) : null,
  };
}

/** 按百分比算出可用 token 上限 */
export function windowBudget(pct, explicit = null) {
  const { window, ...rest } = resolveContextWindow(explicit);
  return { limitTokens: Math.floor(window * (Math.max(1, Math.min(100, Number(pct) || 70)) / 100)), window, ...rest };
}

/** 某任务在会话里已占用的比例（用真实窗口，而非它自己记录的值） */
export function usagePct(task, explicitWindow = null) {
  const used = Number(task?.projection?.contextUsed || 0);
  const recorded = Number(task?.projection?.contextWindow || 0);
  const win = Number(explicitWindow) > 0 ? Number(explicitWindow) : (recorded > 0 ? recorded : resolveContextWindow().window);
  if (!used || !win) return null;
  return Math.round((used / win) * 100);
}

/** 未取整的占用百分比（阈值判定用，避免 69.9% 被四舍五入成 70% 误触发） */
export function usageRatioPct(task, explicitWindow = null) {
  const used = Number(task?.projection?.contextUsed || 0);
  const recorded = Number(task?.projection?.contextWindow || 0);
  const win = Number(explicitWindow) > 0 ? Number(explicitWindow) : (recorded > 0 ? recorded : resolveContextWindow().window);
  if (!used || !win) return null;
  return (used / win) * 100;
}
