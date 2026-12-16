import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { canonicalHelperSourcePath, resolveProjectIdentityAsync, verifyAndCacheNativeCanonicalProjectPath } from "./project-identity.js";
import { POWERSHELL_UTF8_OUTPUT_LINE } from "./powershell-transport.js";

const execFileAsync = promisify(execFile);

export interface UnityProjectProcess {
  processId: number;
  processStartedAt: string;
  executablePath: string;
  argv: string[];
  projectPath: string;
}

export interface UnityProjectCloseResult {
  requested: number;
  remaining: number;
}

interface DiscoveredUnityProjectProcess extends UnityProjectProcess {
  canonicalInputPath?: string;
  canonicalResult?: Record<string, unknown>;
}

/**
 * 按 Win32 CommandLineToArgvW 规则解析 Windows 命令行，避免在 PowerShell 内使用 Add-Type 调用 csc.exe。
 * 引号外空白分隔参数；引号前的 2n/2n+1 个反斜杠遵循 Win32 转义约定，引号内连续 "" 产生单个字面引号。
 */
export function parseWindowsCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let index = 0;
  const length = commandLine.length;
  while (index < length) {
    while (index < length && (commandLine[index] === " " || commandLine[index] === "\t")) index += 1;
    if (index >= length) break;
    let current = "";
    let inQuotes = false;
    while (index < length) {
      const ch = commandLine[index];
      if (!inQuotes && (ch === " " || ch === "\t")) break;
      if (ch === "\\") {
        let backslashes = 0;
        while (index < length && commandLine[index] === "\\") {
          backslashes += 1;
          index += 1;
        }
        if (index < length && commandLine[index] === "\"") {
          current += "\\".repeat(Math.floor(backslashes / 2));
          if (backslashes % 2 === 1) {
            current += "\"";
            index += 1;
          } else {
            inQuotes = !inQuotes;
            index += 1;
          }
        } else {
          current += "\\".repeat(backslashes);
        }
      } else if (ch === "\"") {
        if (inQuotes && index + 1 < length && commandLine[index + 1] === "\"") {
          current += "\"";
          index += 2;
        } else {
          inQuotes = !inQuotes;
          index += 1;
        }
      } else {
        current += ch;
        index += 1;
      }
    }
    args.push(current);
  }
  return args;
}

/** 内部解析函数保留单次 PowerShell 内联返回的规范化结果，供 findUnityProjectProcesses 校验与复用。 */
function parseDiscoveredUnityProjectProcesses(stdout: string): DiscoveredUnityProjectProcess[] {
  const text = stdout.trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.flatMap((item): DiscoveredUnityProjectProcess[] => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (!Number.isInteger(record.processId) || Number(record.processId) <= 0
      || typeof record.processStartedAt !== "string" || !Number.isFinite(Date.parse(record.processStartedAt))
      || typeof record.executablePath !== "string" || basename(record.executablePath).toLowerCase() !== "unity.exe") return [];
    let argv: string[];
    if (Array.isArray(record.argv) && record.argv.every((value) => typeof value === "string")) {
      argv = record.argv as string[];
    } else if (typeof record.commandLine === "string" && record.commandLine.trim().length > 0) {
      argv = parseWindowsCommandLine(record.commandLine);
    } else {
      return [];
    }
    if (argv.some((value) => value.toLowerCase() === "-batchmode")) return [];
    const projectIndex = argv.findIndex((value) => value.toLowerCase() === "-projectpath");
    if (projectIndex < 0 || !argv[projectIndex + 1]) return [];
    const canonicalInputPath = typeof record.canonicalInputPath === "string" ? record.canonicalInputPath : undefined;
    const canonicalResult = record.canonicalResult && typeof record.canonicalResult === "object" && !Array.isArray(record.canonicalResult)
      ? record.canonicalResult as Record<string, unknown>
      : undefined;
    return [{
      processId: Number(record.processId),
      processStartedAt: new Date(Date.parse(record.processStartedAt)).toISOString(),
      executablePath: record.executablePath,
      argv,
      projectPath: argv[projectIndex + 1],
      ...(canonicalInputPath && canonicalResult ? { canonicalInputPath, canonicalResult } : {}),
    }];
  });
}

/** 解析带显式 -projectPath、可正向归因的 interactive Unity.exe 命令行观察。 */
export function parseUnityProjectProcessDiscoveryOutput(stdout: string): UnityProjectProcess[] {
  return parseDiscoveredUnityProjectProcesses(stdout).map(({ canonicalInputPath: _in, canonicalResult: _res, ...item }) => item);
}

/** 枚举可提供显式项目参数的 Unity.exe，并以 CanonicalPath v1 精确归因；不覆盖 Registry 正式会话证明。 */
export async function findUnityProjectProcesses(instanceId: string, canonicalProjectPath: string, timeoutMs = 10_000): Promise<UnityProjectProcess[]> {
  if (process.platform !== "win32" || timeoutMs < 1) return [];
  const startedAt = Date.now();
  let helperSource: string | undefined;
  try { helperSource = canonicalHelperSourcePath(); } catch { helperSource = undefined; }
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_UNITY_PROCESS_DISCOVERY_SCRIPT],
    {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: helperSource ? { ...process.env, UNITY_CLI_CANONICAL_HELPER_SOURCE: helperSource } : process.env,
    },
  );
  const matches: UnityProjectProcess[] = [];
  for (const candidate of parseDiscoveredUnityProjectProcesses(stdout)) {
    const publicCandidate: UnityProjectProcess = {
      processId: candidate.processId,
      processStartedAt: candidate.processStartedAt,
      executablePath: candidate.executablePath,
      argv: candidate.argv,
      projectPath: candidate.projectPath,
    };
    if (candidate.canonicalInputPath === candidate.projectPath && candidate.canonicalResult) {
      try {
        if (verifyAndCacheNativeCanonicalProjectPath(candidate.projectPath, candidate.canonicalResult).instanceId === instanceId) {
          matches.push(publicCandidate);
        }
      } catch {
        // 原生规范化失败或 SHA-256 校验未通过时，不得将该候选视为项目 claim。
      }
      continue;
    }
    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
    if (remainingMs < 1) break;
    try {
      if ((await resolveProjectIdentityAsync(candidate.projectPath, { timeoutMs: remainingMs })).instanceId === instanceId) matches.push(publicCandidate);
    } catch {
      // Canonicalization could not prove this candidate; it must not become a project claim.
    }
  }
  return matches.sort((left, right) => left.processId - right.processId);
}

/** 仅向已按项目与启动身份冻结的交互式 Editor 发送正常关闭，并在同一预算内等待退出。 */
export async function closeUnityProjectProcesses(processes: UnityProjectProcess[], timeoutMs: number): Promise<UnityProjectCloseResult> {
  if (process.platform !== "win32") throw new Error("Normal Unity Editor close is available only on Windows.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Unity Editor close deadline has elapsed.");
  if (processes.length === 0) return { requested: 0, remaining: 0 };
  const payload = Buffer.from(JSON.stringify(processes.map((item) => ({
    processId: item.processId,
    processStartedAt: item.processStartedAt,
  }))), "utf8").toString("base64");
  const deadlineMs = Date.now() + timeoutMs;
  const { stdout } = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_UNITY_PROCESS_CLOSE_SCRIPT], {
    timeout: timeoutMs + 1_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    env: {
      ...process.env,
      UNITYCLI_CLOSE_PROCESSES_BASE64: payload,
      UNITYCLI_CLOSE_DEADLINE_MS: String(deadlineMs),
    },
  });
  const value = JSON.parse(stdout.trim()) as Partial<UnityProjectCloseResult>;
  if (!Number.isSafeInteger(value.requested) || Number(value.requested) < 0
    || !Number.isSafeInteger(value.remaining) || Number(value.remaining) < 0) {
    throw new Error("Unity Editor close returned an invalid process result.");
  }
  return { requested: Number(value.requested), remaining: Number(value.remaining) };
}

export const WINDOWS_UNITY_PROCESS_CLOSE_SCRIPT = `${POWERSHELL_UTF8_OUTPUT_LINE}
$ErrorActionPreference = 'Stop'
$items = @([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:UNITYCLI_CLOSE_PROCESSES_BASE64)) | ConvertFrom-Json)
$deadline = [int64]$env:UNITYCLI_CLOSE_DEADLINE_MS
$requested = 0
function Get-ExactProcess($item) {
  try { $candidate = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$item.processId) -ErrorAction Stop } catch { return $null }
  if ($null -eq $candidate) { return $null }
  $actual = [DateTimeOffset](([DateTime]$candidate.CreationDate).ToUniversalTime())
  $expected = [DateTimeOffset]([DateTime]::Parse([string]$item.processStartedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime())
  if ($actual.ToUnixTimeMilliseconds() -ne $expected.ToUnixTimeMilliseconds()) { return $null }
  try { return Get-Process -Id ([int]$item.processId) -ErrorAction Stop } catch { return $null }
}
foreach ($item in $items) {
  $candidate = Get-ExactProcess $item
  if ($null -ne $candidate -and $candidate.MainWindowHandle -ne 0 -and $candidate.CloseMainWindow()) { $requested++ }
}
$remaining = 0
while ($true) {
  $remaining = 0
  foreach ($item in $items) { if ($null -ne (Get-ExactProcess $item)) { $remaining++ } }
  if ($remaining -eq 0 -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) { break }
  Start-Sleep -Milliseconds 100
}
[Console]::Out.WriteLine((@{ requested=$requested; remaining=$remaining } | ConvertTo-Json -Compress))`;

export const WINDOWS_UNITY_PROCESS_DISCOVERY_SCRIPT = `${POWERSHELL_UTF8_OUTPUT_LINE}
$ErrorActionPreference = 'Stop'
function Split-UnityCliCommandLine([string]$cmd) {
  $tokens = New-Object 'System.Collections.Generic.List[string]'
  if ([string]::IsNullOrEmpty($cmd)) { return ,$tokens }
  $i = 0; $len = $cmd.Length
  while ($i -lt $len) {
    while ($i -lt $len -and ($cmd[$i] -eq ' ' -or $cmd[$i] -eq [char]9)) { $i++ }
    if ($i -ge $len) { break }
    $sb = New-Object System.Text.StringBuilder
    $inQuotes = $false
    while ($i -lt $len) {
      $c = $cmd[$i]
      if (-not $inQuotes -and ($c -eq ' ' -or $c -eq [char]9)) { break }
      if ($c -eq '\\') {
        $bs = 0
        while ($i -lt $len -and $cmd[$i] -eq '\\') { $bs++; $i++ }
        if ($i -lt $len -and $cmd[$i] -eq '"') {
          if ($bs -ge 2) { [void]$sb.Append('\\', [int][Math]::Floor($bs / 2)) }
          if (($bs % 2) -eq 1) { [void]$sb.Append('"'); $i++ } else { $inQuotes = -not $inQuotes; $i++ }
        } else { [void]$sb.Append('\\', $bs) }
      } elseif ($c -eq '"') {
        if ($inQuotes -and ($i + 1) -lt $len -and $cmd[$i + 1] -eq '"') { [void]$sb.Append('"'); $i += 2 }
        else { $inQuotes = -not $inQuotes; $i++ }
      } else { [void]$sb.Append($c); $i++ }
    }
    [void]$tokens.Add($sb.ToString())
  }
  return ,$tokens
}
$raw = @(Get-CimInstance Win32_Process -Filter "Name='Unity.exe'" -ErrorAction Stop)
$helperLoaded = $false
$resolvedCache = @{}
$items = @($raw | ForEach-Object {
  $entry = [ordered]@{
    processId = [int]$_.ProcessId
    processStartedAt = ([DateTime]$_.CreationDate).ToUniversalTime().ToString('O')
    executablePath = $_.ExecutablePath
    commandLine = $_.CommandLine
  }
  if ($env:UNITY_CLI_CANONICAL_HELPER_SOURCE -and -not [string]::IsNullOrWhiteSpace($_.CommandLine)) {
    $argv = Split-UnityCliCommandLine $_.CommandLine
    $isBatch = $false
    $projectPath = $null
    for ($k = 0; $k -lt $argv.Count; $k++) {
      $lower = $argv[$k].ToLowerInvariant()
      if ($lower -eq '-batchmode') { $isBatch = $true; break }
      if ($lower -eq '-projectpath' -and ($k + 1) -lt $argv.Count -and -not [string]::IsNullOrEmpty($argv[$k + 1])) { $projectPath = $argv[$k + 1] }
    }
    if (-not $isBatch -and $null -ne $projectPath) {
      if (-not $helperLoaded) {
        Add-Type -Path $env:UNITY_CLI_CANONICAL_HELPER_SOURCE
        $helperLoaded = $true
      }
      if (-not $resolvedCache.ContainsKey($projectPath)) {
        try { $resolvedCache[$projectPath] = [UnityCli.UnityCliCanonicalProjectPath]::Resolve($projectPath) } catch { $resolvedCache[$projectPath] = $null }
      }
      if ($null -ne $resolvedCache[$projectPath]) {
        $entry['canonicalInputPath'] = $projectPath
        $entry['canonicalResult'] = $resolvedCache[$projectPath]
      }
    }
  }
  $entry
})
ConvertTo-Json -InputObject $items -Compress -Depth 6`;
