# add-to-path.ps1 —— 把 msgbox\bin 加入【用户级】PATH（幂等；只提供，不自动执行）。
#
# 行为（执行前请阅读）：
#   1. 只读取/修改【用户级】PATH（注册表 HKCU\Environment 的 Path，或当前进程可见的用户 PATH）。
#      绝不写机器级 PATH（HKLM / Machine），不改系统环境变量。
#   2. 首次执行前，把当前用户 PATH 的原值备份到
#      %USERPROFILE%\.msgbox\path-backup.txt。若该备份文件已存在，则不覆盖
#      （保留第一次的备份，便于回滚到最初的 PATH）。
#   3. 幂等：若用户 PATH 已包含 msgbox\bin，则什么也不改，直接提示已存在。
#      重复执行不会重复追加。
#   4. 不重启 hub、不重启任何应用；新开的终端才会看到更新后的用户 PATH。
#
# 单独下载的 msgbox-hub.exe 第一次释放程序文件后会自动运行它一次；在仓库里用时由你自己决定是否运行。

$ErrorActionPreference = 'Stop'

# 仓库里的 bin 目录（按本脚本所在位置算，仓库放在哪都行）。
$binDir = (Resolve-Path (Join-Path $PSScriptRoot '..\bin')).Path
$backupDir = Join-Path $env:USERPROFILE '.msgbox'
$backupFile = Join-Path $backupDir 'path-backup.txt'

# 读取当前用户级 PATH（HKCU\Environment），不读取机器级。
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($null -eq $userPath) { $userPath = '' }

# 幂等判断：按条目精确匹配，避免把同名子串误判为已存在。
$entries = $userPath -split ';' | Where-Object { $_ -ne '' }
if ($entries -contains $binDir) {
    Write-Host "msgbox\bin 已在用户 PATH 中，无需修改。"
    exit 0
}

# 备份：目录不存在先建；备份文件已存在则不覆盖首次备份。
if (-not (Test-Path -LiteralPath $backupDir)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}
if (-not (Test-Path -LiteralPath $backupFile)) {
    Set-Content -LiteralPath $backupFile -Value $userPath -Encoding UTF8
    Write-Host "已备份原用户 PATH 到 $backupFile"
} else {
    Write-Host "备份文件已存在，保留首次备份：$backupFile"
}

# 追加到用户级 PATH（不动机器级）。
$newPath = if ($userPath -eq '') { $binDir } else { $userPath.TrimEnd(';') + ';' + $binDir }
[Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
Write-Host "已将 $binDir 加入用户 PATH。新开的终端生效；无需重启 hub。"
