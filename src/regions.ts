import { poolOfRegion, type Pool } from "./policy.ts";

export interface RegionInfo {
  id: string;
  nameZh: string;
  pool: Pool;
}

export const BUILTIN_REGIONS: RegionInfo[] = [
  // Overseas & Hong Kong (200 GB Pool)
  { id: "cn-hongkong", nameZh: "中国（香港）", pool: "overseas" },
  { id: "ap-northeast-1", nameZh: "日本（东京）", pool: "overseas" },
  { id: "ap-southeast-1", nameZh: "新加坡", pool: "overseas" },
  { id: "ap-southeast-3", nameZh: "马来西亚（吉隆坡）", pool: "overseas" },
  { id: "ap-southeast-5", nameZh: "印度尼西亚（雅加达）", pool: "overseas" },
  { id: "ap-southeast-6", nameZh: "菲律宾（马尼拉）", pool: "overseas" },
  { id: "ap-southeast-7", nameZh: "泰国（曼谷）", pool: "overseas" },
  { id: "ap-northeast-2", nameZh: "韩国（首尔）", pool: "overseas" },
  { id: "us-west-1", nameZh: "美国（硅谷）", pool: "overseas" },
  { id: "us-east-1", nameZh: "美国（弗吉尼亚）", pool: "overseas" },
  { id: "eu-central-1", nameZh: "德国（法兰克福）", pool: "overseas" },
  { id: "eu-west-1", nameZh: "英国（伦敦）", pool: "overseas" },
  { id: "me-east-1", nameZh: "阿联酋（迪拜）", pool: "overseas" },
  { id: "me-central-1", nameZh: "沙特（利雅得）", pool: "overseas" },
  { id: "na-south-1", nameZh: "墨西哥", pool: "overseas" },
  // Mainland China (20 GB Pool)
  { id: "cn-hangzhou", nameZh: "华东1（杭州）", pool: "mainland" },
  { id: "cn-shanghai", nameZh: "华东2（上海）", pool: "mainland" },
  { id: "cn-nanjing", nameZh: "华东5（南京）", pool: "mainland" },
  { id: "cn-fuzhou", nameZh: "华东6（福州）", pool: "mainland" },
  { id: "cn-wuhan-lr", nameZh: "华中1（武汉）", pool: "mainland" },
  { id: "cn-qingdao", nameZh: "华北1（青岛）", pool: "mainland" },
  { id: "cn-beijing", nameZh: "华北2（北京）", pool: "mainland" },
  { id: "cn-zhangjiakou", nameZh: "华北3（张家口）", pool: "mainland" },
  { id: "cn-huhehaote", nameZh: "华北5（呼和浩特）", pool: "mainland" },
  { id: "cn-wulanchabu", nameZh: "华北6（乌兰察布）", pool: "mainland" },
  { id: "cn-shenzhen", nameZh: "华南1（深圳）", pool: "mainland" },
  { id: "cn-heyuan", nameZh: "华南2（河源）", pool: "mainland" },
  { id: "cn-guangzhou", nameZh: "华南3（广州）", pool: "mainland" },
  { id: "cn-chengdu", nameZh: "西南1（成都）", pool: "mainland" },
];

const REGION_NAME_MAP = new Map(BUILTIN_REGIONS.map((r) => [r.id, r.nameZh]));

export function regionNameZh(regionId: string, dynamicMap?: Record<string, string>): string {
  return dynamicMap?.[regionId] ?? REGION_NAME_MAP.get(regionId) ?? regionId;
}

export function getFallbackRegions(): RegionInfo[] {
  return BUILTIN_REGIONS;
}

export function normalizeRegionCatalog(
  apiRegions: Array<{ regionId: string; localName: string }> | null,
): RegionInfo[] {
  if (!apiRegions || apiRegions.length === 0) return BUILTIN_REGIONS;
  const seen = new Set<string>();
  const out: RegionInfo[] = [];
  for (const r of apiRegions) {
    if (!r.regionId || seen.has(r.regionId)) continue;
    seen.add(r.regionId);
    out.push({
      id: r.regionId,
      nameZh: r.localName || regionNameZh(r.regionId),
      pool: poolOfRegion(r.regionId),
    });
  }
  return out.length > 0 ? out : BUILTIN_REGIONS;
}
