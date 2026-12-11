// 原生文件夹选择对话框的脚本生成（纯函数，无副作用，便于单测）。
// 中文路径必须用 -EncodedCommand（UTF-16LE base64）传参：
// 写 .ps1 文件时若用 ascii 或 UTF-8 无 BOM，Windows PowerShell 5.1 会把中文读坏。

/**
 * 生成传给 `powershell -EncodedCommand <返回字符串>` 的 base64 脚本。
 * @param {string} initialDir 对话框打开时预设的目录（可为空）
 * @returns {string} UTF-16LE base64 编码的 PowerShell 脚本
 */
export function buildPickFolderCommand(initialDir) {
  // PowerShell 单引号字符串是纯字面量：反斜杠不转义，只有单引号本身要写成 ''。
  // 不能用 JSON.stringify —— 双引号里虽然也不解释反斜杠，但它会把 \ 翻倍，
  // UNC 前缀 \\server 会被破坏（实测 Directory.Exists 返回 False）。
  const raw = typeof initialDir === 'string' ? initialDir : '';
  const ps = "'" + raw.replace(/'/g, "''") + "'";
  const script =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n' +
    'Add-Type -AssemblyName System.Windows.Forms\r\n' +
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog\r\n' +
    `$d.SelectedPath = ${ps}\r\n` +
    '$d.ShowNewFolderButton = $true\r\n' +
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ("selected=" + $d.SelectedPath) }\r\n';
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** 从 EncodedCommand 的 base64 还原脚本原文（单测/排障用）。 */
export function decodePickFolderCommand(encoded) {
  return Buffer.from(encoded, 'base64').toString('utf16le');
}
