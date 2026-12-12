// D1 的本地等价实现：把 Cloudflare D1 的接口（prepare/bind/first/all/run/batch/exec）
// 套在 Node 自带的 node:sqlite 上。仅测试与本地调试用——生产环境用真正的 D1 绑定。
//
// 这样 test/test.mjs 里所有元数据相关的断言跑的是**真 SQLite**，不是手写的假实现，
// 能真的验证建表语句、ON CONFLICT、事务回滚这些行为。
import { DatabaseSync } from 'node:sqlite';

export function createTestDb() {
  const sqlite = new DatabaseSync(':memory:');

  function statement(query, params) {
    return {
      bind: function() {
        const args = Array.prototype.slice.call(arguments).map(function(v) {
          return v === undefined ? null : v;
        });
        return statement(query, args);
      },
      first: async function(col) {
        const row = sqlite.prepare(query).get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      all: async function() {
        return { results: sqlite.prepare(query).all(...params), success: true, meta: {} };
      },
      run: async function() {
        const r = sqlite.prepare(query).run(...params);
        return {
          success: true,
          results: [],
          meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) }
        };
      },
      raw: async function() {
        const rows = sqlite.prepare(query).all(...params);
        return rows.map(function(row) { return Object.values(row); });
      }
    };
  }

  return {
    prepare: function(query) { return statement(query, []); },
    batch: async function(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    // 复刻 D1 的真实语义：exec() 按**行**切分执行（多行单语句会报 incomplete input），
    // 所以这里也按行执行。生产代码里的建表已改成 batch(prepare)，这里保持忠实以免回归。
    exec: async function(query) {
      const lines = String(query).split('\n').map(function(x) { return x.trim(); }).filter(function(x) { return x; });
      for (const line of lines) sqlite.exec(line);
      return { count: 0, duration: 0 };
    },
    // 测试用：直接拿到底层连接做断言
    _sqlite: sqlite
  };
}
