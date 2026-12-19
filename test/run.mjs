// 一键测试入口：node test/run.mjs
// 1) 对 ../src/ 下每个 ES module 做语法检查
// 2) 跑 e2e 测试（mock R2 + 直调 worker.fetch）
// 3) 跑前端静态断言 + 生成的客户端 JS 语法检查
import { readdirSync } from 'fs';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const dir = dirname(fileURLToPath(import.meta.url));
const srcDir = join(dir, '..', 'src');
const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith('.js')).sort();

function run(label, args) {
  console.log('\n========== ' + label + ' ==========');
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: dir });
  // spawnSync 失败时 status 为 null（ENOENT/EINVAL…），不能当成 0 = 成功
  return r.status === null ? 1 : r.status;
}

console.log('\n========== src/ 语法检查 ==========');
let s1 = 0;
for (const file of srcFiles) {
  const r = spawnSync(process.execPath, ['--check', join(srcDir, file)], { stdio: 'inherit', cwd: dir });
  if (r.status !== 0) { console.error('语法检查失败: src/' + file); s1 = 1; }
}
console.log('检查了 ' + srcFiles.length + ' 个 src 模块');
const s2 = run('e2e 测试 (test.mjs)', [join(dir, 'test.mjs')]);
const s3 = run('前端静态断言 (extract.mjs)', [join(dir, 'extract.mjs')]);
const s4 = run('客户端 JS 语法检查', ['--check', join(dir, 'client.js')]);

const failed = s1 || s2 || s3 || s4;
console.log('\n' + (failed ? '!!! 存在失败项' : '=== 全部通过 ==='));
process.exit(failed ? 1 : 0);
