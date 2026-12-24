import { ASSET_TYPES, type AssetType } from "@opencode-ai/asset-service/metadata"

/**
 * 普通 AI 资产中心展示 / 可选的资产类型（029 T013，FR-001 / FR-010）。
 *
 * `ASSET_TYPES` 新增了 `site_skill`，但站点技能只在治理台与浏览器站点技能运行时出现：
 * 普通资产中心的列表由服务端固定排除，类型导航也不得提供入口。两处共用这一份派生，
 * 不在组件里各筛一次（`#002-06`）。
 */
export type 普通资产类型 = Exclude<AssetType, "site_skill">

export const 普通资产类型: readonly 普通资产类型[] = ASSET_TYPES.filter(
  (type): type is 普通资产类型 => type !== "site_skill",
)
