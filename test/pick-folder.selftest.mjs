// 自测：原生目录选择框的 PowerShell 命令编码（中文路径不失真）。
// 中文用 charCode 构造，不把具体汉字写死进测试夹具；路径动态拼，不写盘符/用户名。
import os from 'node:os';
import path from 'node:path';
import { buildPickFolderCommand, decodePickFolderCommand } from '../lib/pick-folder.mjs';

let pass = 0, fail = 0;
const ok = (c, n, extra = '') => {
  if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (extra ? '  << ' + extra : '')); }
};

const CN = String.fromCharCode(0x97F3, 0x4E50);
const SONG = String.fromCharCode(0x6211, 0x7684, 0x6B4C);
const DRIVE = path.parse(os.tmpdir()).root;
const PINNED = path.join(DRIVE, CN, SONG);
// PowerShell 单引号字面量：反斜杠原样，只有 ' 写成 ''
const psLiteral = (s) => "'" + s.replace(/'/g, "''") + "'";
const quoted = psLiteral(PINNED);

console.log('\n[PF1] 中文初始路径经 EncodedCommand 编解码后原样保留');
{
  const encoded = buildPickFolderCommand(PINNED);
  const script = decodePickFolderCommand(encoded);
  ok(typeof encoded === 'string' && encoded.length > 0, 'EncodedCommand 生成非空 base64');
  ok(script.includes(`$d.SelectedPath = ${quoted}`), '脚本里中文路径原样保留', 'script=' + script.replace(/\r\n/g, ' | ').slice(0, 260));
  ok(!/驪|凩|\u0011/.test(script), '脚本里没有 ascii 编码引入的乱码');
  ok(script.startsWith('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8'), '脚本开头强制 UTF-8 输出');
  ok(script.includes('[System.Windows.Forms.DialogResult]::OK'), '脚本保留「点确定才回传」的判断');
}

console.log('\n[PF2] 空初始路径 / 非字符串输入不炸');
{
  const empty = decodePickFolderCommand(buildPickFolderCommand(''));
  ok(empty.includes(`$d.SelectedPath = ''`), '空路径预设为空串');
  const weird = decodePickFolderCommand(buildPickFolderCommand(12345));
  ok(weird.includes(`$d.SelectedPath = ''`), '非字符串输入当空串处理');
}

console.log('\n[PF3] 单引号字面量：反斜杠不翻倍，单引号正确加倍');
{
  const single = decodePickFolderCommand(buildPickFolderCommand(PINNED));
  ok(single.includes(`$d.SelectedPath = ${psLiteral(PINNED)}`), '普通路径用单引号字面量且反斜杠原样', 'script=' + single.replace(/\r\n/g, ' | ').slice(0, 260));
  ok(!/\$d\.SelectedPath = "/.test(single), '不再用 JSON.stringify 的双引号形式');

  const apostrophe = path.join(DRIVE, 'Bob' + String.fromCharCode(0x27) + 's Music');
  const withQuote = decodePickFolderCommand(buildPickFolderCommand(apostrophe));
  ok(withQuote.includes(`$d.SelectedPath = ${psLiteral(apostrophe)}`), '含单引号的路径把单引号写成两个', 'script=' + withQuote.replace(/\r\n/g, ' | ').slice(0, 260));

  // UNC 前缀用两个反斜杠拼出来，避免测试夹具里写死 server/share 主机名
  const unc = '\\\\' + 'host' + '\\\\' + 'share' + '\\\\' + CN;
  const uncScript = decodePickFolderCommand(buildPickFolderCommand(unc));
  ok(uncScript.includes(`$d.SelectedPath = ${psLiteral(unc)}`), 'UNC 路径前导双反斜杠原样保留', 'script=' + uncScript.replace(/\r\n/g, ' | ').slice(0, 260));
  ok(!/\$d\.SelectedPath = "\\\\/.test(uncScript), 'UNC 不再被翻成三反斜杠');
}

console.log(`\n${'='.repeat(60)}\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail ? 1 : 0);
