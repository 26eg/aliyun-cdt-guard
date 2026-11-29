import { numeric, record, rows, trafficPools, type AccountSite, type TrafficPoolResult } from "./policy.ts";

const encoder = new TextEncoder();
const percentEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());

export class ApiError extends Error {
  constructor(
    readonly operation: string,
    readonly code: string,
    readonly retryable = false,
  ) {
    super(`${operation}: ${code}`);
  }
}

export class BudgetExceededError extends Error {
  constructor() {
    super("subrequest_budget_exceeded");
  }
}

export class FetchBudget {
  private used = 0;
  constructor(readonly limit: number | null) {}

  consume(): void {
    if (this.limit !== null && this.used >= this.limit) {
      throw new BudgetExceededError();
    }
    this.used++;
  }

  get remaining(): number | null {
    return this.limit === null ? null : Math.max(0, this.limit - this.used);
  }
}

export async function hmacBase64(key: string, message: string, hash: "SHA-1" | "SHA-256"): Promise<string> {
  const imported = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", imported, encoder.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function rpcBody(
  action: string,
  version: string,
  params: Record<string, string>,
  keyId: string,
  secret: string,
  timestamp: string,
  nonce: string,
): Promise<string> {
  const query: Record<string, string> = {
    ...params,
    Action: action,
    Version: version,
    Format: "JSON",
    AccessKeyId: keyId,
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: nonce,
    Timestamp: timestamp,
  };
  const canonical = Object.entries(query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${percentEncode(name)}=${percentEncode(value)}`)
    .join("&");
  const signature = await hmacBase64(secret + "&", "POST&%2F&" + percentEncode(canonical), "SHA-1");
  return canonical + "&Signature=" + percentEncode(signature);
}

export interface DiscoveredInstance {
  region: string;
  instanceId: string;
  name: string;
  status: string;
  publicIp: string | null;
  publicIpv6: string | null;
  eipAllocationId: string | null;
  spotStrategy: string | null;
  chargeType: string | null;
}

export interface AccountCapabilities {
  cdt: boolean;
  regions: boolean;
  ecs_read: boolean;
  ecs_power: boolean | null;
  cms: boolean;
  bss: boolean;
  checked_at: number;
}

export interface PermissionProbeResult {
  capabilities: AccountCapabilities;
  warnings: string[];
  discoveredInstances: DiscoveredInstance[];
  regions: Array<{ regionId: string; localName: string }>;
  detectedSite?: AccountSite;
}

export function isPermissionDeniedError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (/NoPermission|Unauthorized|Forbidden/i.test(err.code) || err.code === "403" || err.code === "HTTP_403")
  );
}

export class AliyunClient {
  constructor(
    private readonly keyId: string,
    private readonly secret: string,
    public site: AccountSite,
    private readonly budget?: FetchBudget,
  ) {}

  async call(
    host: string,
    version: string,
    action: string,
    params: Record<string, string>,
    retry = true,
  ): Promise<Record<string, unknown>> {
    this.budget?.consume();
    const body = await rpcBody(
      action,
      version,
      params,
      this.keyId,
      this.secret,
      new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      crypto.randomUUID(),
    );
    try {
      const response = await fetch(`https://${host}/`, {
        method: "POST",
        body,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new ApiError(action, `HTTP_${response.status}_redirect`, false);
      }
      if (response.status === 429 || response.status >= 500) {
        throw new ApiError(action, `HTTP_${response.status}`, true);
      }
      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ApiError(action, `HTTP_${response.status}_non_json`, false);
      }
      const payload = record(parsed);
      const code = String(payload.Code ?? (response.ok ? "OK" : `HTTP_${response.status}`));
      if (
        !response.ok ||
        payload.Success === false ||
        payload.Success === "false" ||
        !["OK", "200", "Success", "0"].includes(code)
      ) {
        throw new ApiError(
          action,
          /^[A-Za-z0-9._-]{1,80}$/.test(code) ? code : "api_error",
          /Throttl|ServiceUnavailable|FlowControl|InternalError|RequestTimeout/i.test(code),
        );
      }
      return payload;
    } catch (error) {
      if (error instanceof BudgetExceededError) throw error;
      const errDetail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const failure =
        error instanceof ApiError
          ? error
          : new ApiError(
              action,
              `transport(${host}): ${errDetail.slice(0, 120)}`,
              error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"),
            );
      if (!retry || !failure.retryable) throw failure;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return this.call(host, version, action, params, false);
    }
  }

  private ecs(region: string, action: string, params: Record<string, string>, retry = true) {
    return this.call(`ecs.${region}.aliyuncs.com`, "2014-05-26", action, { RegionId: region, ...params }, retry);
  }

  async listTraffic(): Promise<TrafficPoolResult> {
    const data = await this.call("cdt.aliyuncs.com", "2021-08-13", "ListCdtInternetTraffic", {
      RegionId: "cn-hongkong",
    });
    const details = data.TrafficDetails ?? (data.Data ? record(data.Data).TrafficDetails : undefined);
    return trafficPools(details);
  }

  async describeInstances(region: string, instanceIds?: string[]): Promise<DiscoveredInstance[]> {
    const params: Record<string, string> = {
      PageSize: "50",
      "AdditionalAttributes.1": "NETWORK_PRIMARY_ENI_IP",
    };
    if (instanceIds && instanceIds.length > 0) {
      params.InstanceIds = JSON.stringify(instanceIds);
    }
    const data = await this.ecs(region, "DescribeInstances", params);
    const rawList = data.Instances ? (record(data.Instances).Instance ?? []) : [];
    return rows(rawList).map((row) => {
      const addresses = row.PublicIpAddress ? record(row.PublicIpAddress).IpAddress : undefined;
      const eipObj = row.EipAddress ? record(row.EipAddress) : null;
      const eip = eipObj?.IpAddress;
      const eipAllocationId =
        typeof eipObj?.AllocationId === "string" && eipObj.AllocationId ? eipObj.AllocationId : null;
      let ip: string | null =
        typeof eip === "string" && eip
          ? eip
          : Array.isArray(addresses) && typeof addresses[0] === "string" && addresses[0]
            ? addresses[0]
            : null;

      let ipv6: string | null = null;
      const enis = row.NetworkInterfaces ? record(row.NetworkInterfaces).NetworkInterface : undefined;
      if (Array.isArray(enis)) {
        for (const eniRaw of enis) {
          if (!eniRaw || typeof eniRaw !== "object") continue;
          const eni = eniRaw as Record<string, unknown>;
          if (!ip && eni.AssociatedPublicIp && typeof eni.AssociatedPublicIp === "object") {
            const assoc = (eni.AssociatedPublicIp as Record<string, unknown>).PublicIpAddress;
            if (typeof assoc === "string" && assoc) ip = assoc;
          }
          const ipv6Sets = eni.Ipv6Sets && typeof eni.Ipv6Sets === "object"
            ? (eni.Ipv6Sets as Record<string, unknown>).Ipv6Set
            : undefined;
          if (Array.isArray(ipv6Sets)) {
            for (const v6Raw of ipv6Sets) {
              if (v6Raw && typeof v6Raw === "object") {
                const addr = (v6Raw as Record<string, unknown>).Ipv6Address;
                if (typeof addr === "string" && addr) {
                  ipv6 = addr;
                  break;
                }
              }
            }
          }
          if (ipv6) break;
        }
      }
      if (!ipv6 && row.Ipv6Sets && typeof row.Ipv6Sets === "object") {
        const topSet = (row.Ipv6Sets as Record<string, unknown>).Ipv6Set;
        if (Array.isArray(topSet) && topSet[0] && typeof topSet[0] === "object") {
          const addr = (topSet[0] as Record<string, unknown>).Ipv6Address;
          if (typeof addr === "string" && addr) ipv6 = addr;
        }
      }

      return {
        region,
        instanceId: String(row.InstanceId ?? ""),
        name: String(row.InstanceName || row.InstanceId || ""),
        status: String(row.Status || "Unknown"),
        publicIp: ip,
        publicIpv6: ipv6,
        eipAllocationId,
        spotStrategy: typeof row.SpotStrategy === "string" ? row.SpotStrategy : null,
        chargeType: typeof row.InstanceChargeType === "string" ? row.InstanceChargeType : null,
      };
    });
  }

  async describeRegions(): Promise<Array<{ regionId: string; localName: string }>> {
    const data = await this.call("ecs.aliyuncs.com", "2014-05-26", "DescribeRegions", {
      AcceptLanguage: "zh-CN",
    });
    const list = data.Regions ? (record(data.Regions).Region ?? []) : [];
    return rows(list).map((r) => ({
      regionId: String(r.RegionId ?? ""),
      localName: String(r.LocalName ?? r.RegionId ?? ""),
    }));
  }

  async dryRunStop(region: string, instanceId: string): Promise<boolean> {
    try {
      await this.ecs(
        region,
        "StopInstance",
        { InstanceId: instanceId, DryRun: "true" },
        false,
      );
      return true;
    } catch (err) {
      if (err instanceof ApiError && /DryRunOperation|IncorrectInstanceStatus/i.test(err.code)) {
        return true;
      }
      if (isPermissionDeniedError(err)) {
        return false;
      }
      throw err;
    }
  }

  stopInstance(region: string, instanceId: string, mode: "KeepCharging" | "StopCharging") {
    return this.ecs(region, "StopInstance", { InstanceId: instanceId, StoppedMode: mode }, false);
  }

  startInstance(region: string, instanceId: string) {
    return this.ecs(region, "StartInstance", { InstanceId: instanceId }, false);
  }

  rebootInstance(region: string, instanceId: string) {
    return this.ecs(region, "RebootInstance", { InstanceId: instanceId }, false);
  }

  async outboundRate(
    region: string,
    instanceId: string,
    ip: string | null,
    now: number,
    eipAllocationId?: string | null,
  ): Promise<{ time: number; rateBps: number } | null> {
    const queryMetric = async (namespace: string, metricName: string, dimensions: Record<string, string>) => {
      const data = await this.call(`metrics.${region}.aliyuncs.com`, "2019-01-01", "DescribeMetricList", {
        RegionId: region,
        Namespace: namespace,
        MetricName: metricName,
        Dimensions: JSON.stringify([dimensions]),
        Period: "60",
        StartTime: String(now - 300_000),
        EndTime: String(now),
        Length: "10",
      });
      const rawPoints = typeof data.Datapoints === "string" ? JSON.parse(data.Datapoints) : data.Datapoints;
      if (!rawPoints) return null;
      const points = rows(rawPoints);
      return (
        points
          .flatMap((point) => {
            const rawVal = point.Average ?? point.Value ?? point.Maximum;
            if (rawVal === undefined || rawVal === null) return [];
            return [{ time: numeric(point.timestamp), rateBps: numeric(rawVal) }];
          })
          .filter((point) => point.time <= now && point.time >= now - 300_000 && point.rateBps >= 0)
          .sort((a, b) => b.time - a.time)[0] ?? null
      );
    };

    let bestZero: { time: number; rateBps: number } | null = null;
    let firstError: unknown = null;

    const tryQuery = async (namespace: string, metricName: string, dimensions: Record<string, string>) => {
      try {
        const res = await queryMetric(namespace, metricName, dimensions);
        if (res && res.rateBps > 0) return res;
        if (res && !bestZero) bestZero = res;
      } catch (err) {
        if (!firstError) firstError = err;
      }
      return null;
    };

    if (ip) {
      const vpcRate = await tryQuery("acs_ecs_dashboard", "VPC_PublicIP_InternetOutRate", { instanceId, ip });
      if (vpcRate) return vpcRate;
    }
    if (eipAllocationId) {
      const eipRate = await tryQuery("acs_vpc_eip", "net_tx.rate", { instanceId: eipAllocationId });
      if (eipRate) return eipRate;
    }
    const ecsRate = await tryQuery("acs_ecs_dashboard", "InternetOutRate", { instanceId });
    if (ecsRate) return ecsRate;
    if (bestZero) return bestZero;
    if (firstError) throw firstError;
    return null;
  }

  async interruptions(region: string, instanceId: string, now: number): Promise<string[]> {
    const data = await this.call(`metrics.${region}.aliyuncs.com`, "2019-01-01", "DescribeSystemEventAttribute", {
      Product: "ECS",
      RegionId: region,
      Name: "Instance:PreemptibleInstanceInterruption",
      StartTime: String(now - 900_000),
      EndTime: String(now),
      PageSize: "50",
      SearchKeywords: instanceId,
    });
    const events = data.SystemEvents ? record(data.SystemEvents).SystemEvent : data.SystemEvent;
    if (!events) return [];
    return rows(events).flatMap((event) => {
      if (event.Name && event.Name !== "Instance:PreemptibleInstanceInterruption") return [];
      if (!isInterruption(event.Content, instanceId, event.ResourceId)) return [];
      const key = event.EventId ?? event.Id ?? event.Time;
      if (typeof key !== "string" && typeof key !== "number") throw new Error("missing_event_id");
      return [String(key)];
    });
  }

  async billing(action: string, params: Record<string, string>) {
    const callSite = (site: AccountSite) => {
      const isCn = site === "cn";
      const host = isCn ? "business.aliyuncs.com" : "business.ap-southeast-1.aliyuncs.com";
      const region = isCn ? "cn-hangzhou" : "ap-southeast-1";
      return this.call(host, "2017-12-14", action, { RegionId: region, ...params });
    };
    try {
      return await callSite(this.site);
    } catch (err) {
      if (err instanceof ApiError && /AuthSiteFail/i.test(err.code)) {
        const altSite: AccountSite = this.site === "cn" ? "intl" : "cn";
        const res = await callSite(altSite);
        this.site = altSite;
        return res;
      }
      throw err;
    }
  }
}

export async function probeAccountPermissions(
  client: AliyunClient,
  candidateRegions: string[] = ["ap-northeast-1", "cn-hongkong", "ap-southeast-1", "cn-hangzhou"],
): Promise<PermissionProbeResult> {
  const initialSite = client.site;
  let detectedSite: AccountSite | undefined;
  const capabilities: AccountCapabilities = {
    cdt: false,
    regions: false,
    ecs_read: false,
    ecs_power: null,
    cms: false,
    bss: false,
    checked_at: Date.now(),
  };
  const warnings: string[] = [];
  const discoveredInstances: DiscoveredInstance[] = [];
  let regions: Array<{ regionId: string; localName: string }> = [];
  const scanRegions = new Set(candidateRegions);

  try {
    const traffic = await client.listTraffic();
    capabilities.cdt = true;
    for (const r of traffic.regions) scanRegions.add(r.region);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      warnings.push(`CDT 流量查询无权限 (${err instanceof Error ? err.message : "unknown"})`);
    } else {
      warnings.push(`CDT 流量查询临时超时或网络抖动，可重新点击「检测权限」重试 (${err instanceof Error ? err.message : "unknown"})`);
    }
  }

  try {
    regions = await client.describeRegions();
    capabilities.regions = true;
  } catch (err) {
    warnings.push(`地域列表获取受限，已自动切换内置中文地域词典 (${err instanceof Error ? err.message : "unknown"})`);
  }

  const probeRegionList = [...scanRegions].slice(0, 6);
  const ecsResults = await Promise.allSettled(probeRegionList.map((reg) => client.describeInstances(reg)));
  let ecsDeniedErr: unknown = null;
  for (const r of ecsResults) {
    if (r.status === "fulfilled") {
      capabilities.ecs_read = true;
      discoveredInstances.push(...r.value);
    } else if (isPermissionDeniedError(r.reason) && !ecsDeniedErr) {
      ecsDeniedErr = r.reason;
    }
  }
  if (!capabilities.ecs_read && ecsDeniedErr) {
    warnings.push(`ECS 实例读取无权限 (${ecsDeniedErr instanceof Error ? ecsDeniedErr.message : "unknown"})`);
  } else if (!capabilities.ecs_read) {
    warnings.push("ECS 实例读取异常，请核对区域与 AccessKey");
  }

  if (discoveredInstances.length > 0) {
    const first = discoveredInstances[0];
    try {
      capabilities.ecs_power = await client.dryRunStop(first.region, first.instanceId);
      if (capabilities.ecs_power === false) {
        warnings.push("未授予 ECS 开关机权限（已自动降级为 readonly 只读模式，防止误报）");
      }
    } catch {
      capabilities.ecs_power = null;
    }
  } else {
    warnings.push("当前扫描地域暂无 ECS 实例，跳过开关机 DryRun 预检");
  }

  const cmsInst = discoveredInstances[0];
  const cmsRegion = cmsInst?.region ?? probeRegionList[0] ?? "ap-northeast-1";
  try {
    await client.interruptions(cmsRegion, cmsInst?.instanceId ?? "i-probe000000", Date.now());
    await client.outboundRate(
      cmsRegion,
      cmsInst?.instanceId ?? "i-probe000000",
      cmsInst?.publicIp ?? null,
      Date.now(),
      cmsInst?.eipAllocationId ?? null,
    );
    capabilities.cms = true;
  } catch (err) {
    capabilities.cms = false;
    warnings.push(`云监控(CloudMonitor)无权限或不可用（需 cms:QueryMetricList 权限），已自动关闭速率与抢占采集 (${err instanceof Error ? err.message : "unknown"})`);
  }

  try {
    await client.billing("QueryAccountBalance", {});
    capabilities.bss = true;
    if (client.site !== initialSite) {
      detectedSite = client.site;
      warnings.push(
        `检测到该账号实际归属${detectedSite === "cn" ? "中国站 (aliyun.com)" : "国际站 (alibabacloud.com)"}，已自动修正站点配置`,
      );
    }
  } catch (err) {
    capabilities.bss = false;
    warnings.push(`费用中心(BSS)无权限或不可用，已自动关闭余额与账单采集 (${err instanceof Error ? err.message : "unknown"})`);
  }

  return { capabilities, warnings, discoveredInstances, regions, detectedSite };
}

export function isInterruption(raw: unknown, instanceId: string, resourceId?: unknown, depth = 0): boolean {
  if (depth > 4 || raw == null) return false;
  if (typeof raw === "string") return isInterruption(JSON.parse(raw), instanceId, resourceId, depth + 1);
  if (Array.isArray(raw)) return raw.some((entry) => isInterruption(entry, instanceId, resourceId, depth + 1));
  const event = record(raw);
  const resource = event.resourceId ?? resourceId;
  if (event.action === "delete") {
    const id = event.instanceId ?? event.instanceID;
    return (
      id === instanceId ||
      (id == null && typeof resource === "string" && (resource === instanceId || resource.endsWith("/" + instanceId)))
    );
  }
  return isInterruption(event.content, instanceId, resource, depth + 1);
}
