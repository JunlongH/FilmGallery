const { AsyncLocalStorage } = require('async_hooks');

// Coordinate every operation on the shared connection, including callbacks and
// prepared statements. A transaction retains the queue until it completes.
function coordinateDatabase(db) {
  const context = new AsyncLocalStorage();
  let tail = Promise.resolve();
  let savepoint = 0;
  const rawRun = db.run.bind(db);
  const own = () => { const state = context.getStore(); return state && state.active; };
  function enqueue(fn) {
    const result = tail.then(fn, fn);
    tail = result.catch(() => {});
    return result;
  }
  function rawSql(sql) {
    return new Promise((resolve, reject) => rawRun(sql, function (err) {
      if (err) reject(err); else resolve(this);
    }));
  }
  function wrapMethod(target, method) {
    const original = target[method].bind(target);
    target[method] = function (...args) {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      const execute = () => new Promise((resolve) => {
        try {
          original(...args, function (...result) {
            try { if (callback) callback.apply(this, result); }
            finally { resolve(); }
          });
        } catch (err) {
          try { if (callback) callback(err); else process.nextTick(() => { throw err; }); }
          finally { resolve(); }
        }
      });
      if (own()) execute(); else enqueue(execute);
      return target;
    };
  }
  for (const method of ['run', 'get', 'all', 'exec']) wrapMethod(db, method);
  const prepare = db.prepare.bind(db);
  db.prepare = function (sql) {
    let statement;
    let prepared;
    const proxy = {};
    function ensurePrepared() {
      if (!prepared) prepared = new Promise((resolve, reject) => {
        statement = prepare(sql, function (err) { if (err) reject(err); else resolve(); });
      });
      return prepared;
    }
    for (const method of ['run', 'get', 'all', 'finalize']) {
      proxy[method] = function (...args) {
        const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        const execute = async () => {
          try {
            await ensurePrepared();
            await new Promise((resolve) => statement[method](...args, function (...result) {
              try { if (callback) callback.apply(this, result); } finally { resolve(); }
            }));
          } catch (err) { if (callback) callback(err); else console.error('[DB] Statement failed:', err.message); }
        };
        if (own()) execute(); else enqueue(execute);
        return proxy;
      };
    }
    return proxy;
  };
  db.withTransaction = async function (fn) {
    if (own()) {
      const name = `fg_nested_${++savepoint}`;
      await rawSql(`SAVEPOINT ${name}`);
      try { const result = await fn(); await rawSql(`RELEASE SAVEPOINT ${name}`); return result; }
      catch (err) {
        try { await rawSql(`ROLLBACK TO SAVEPOINT ${name}`); await rawSql(`RELEASE SAVEPOINT ${name}`); } catch (_) {}
        throw err;
      }
    }
    return enqueue(async () => {
      const state = { active: true };
      return context.run(state, async () => {
        await rawSql('BEGIN');
        try { const result = await fn(); await rawSql('COMMIT'); return result; }
        catch (err) { try { await rawSql('ROLLBACK'); } catch (_) {} throw err; }
        finally { state.active = false; }
      });
    });
  };
  return db;
}
module.exports = { coordinateDatabase };
