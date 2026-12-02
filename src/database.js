import { performance } from 'node:perf_hooks';

const mysqlStatementMetrics = `
  SELECT TIMER_WAIT / 1000000000 AS statementMs,
         LOCK_TIME / 1000000000 AS lockTimeMs,
         ROWS_EXAMINED AS rowsExamined
  FROM performance_schema.events_statements_history AS history
  JOIN performance_schema.threads AS threads USING (THREAD_ID)
  WHERE threads.PROCESSLIST_ID = CONNECTION_ID()
  ORDER BY history.EVENT_ID DESC LIMIT 1`;

function describeQueryError(error, phase) {
  const { code, message } = error;
  let timeoutSource = null;
  let databaseCanceled = null;
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
    timeoutSource = 'mysql_driver';
  } else if (code === 'ER_QUERY_TIMEOUT' || code === 'ER_STATEMENT_TIMEOUT'
    || (code === '57014' && /statement timeout/i.test(message))) {
    timeoutSource = 'database_statement';
    databaseCanceled = true;
  } else if (code === 'ER_LOCK_WAIT_TIMEOUT' || (code === '55P03' && /lock timeout/i.test(message))) {
    timeoutSource = 'database_lock';
    databaseCanceled = true;
  } else if (code === '57014' || code === 'ER_QUERY_INTERRUPTED') {
    databaseCanceled = true;
  } else if (phase === 'connect' && (code === 'ETIMEDOUT' || /timeout/i.test(message))) {
    timeoutSource = 'connection';
  }
  return { phase, code: code ?? null, message, timeoutSource, databaseCanceled };
}

async function runReadOnly(pool, config, sql, collectMetrics, timeoutMs) {
  const isMysql = config.type === 'mysql';
  const connectStarted = performance.now();
  let connection;
  try {
    connection = await (isMysql ? pool.getConnection() : pool.connect());
  } catch (error) {
    return { error: describeQueryError(error, 'connect'), metrics: { connectMs: performance.now() - connectStarted } };
  }

  const metrics = { connectMs: performance.now() - connectStarted, timeoutMs: timeoutMs ?? config.timeout };
  let result;
  let discardConnection = false;
  try {
    if (!isMysql && timeoutMs !== undefined) {
      try {
        await connection.query("SELECT set_config('statement_timeout', $1, false)", [String(timeoutMs)]);
      } catch (error) {
        return { error: describeQueryError(error, 'setup'), metrics };
      }
    }
    const queryStarted = performance.now();
    try {
      const response = await (isMysql
        ? connection.query({ sql, timeout: metrics.timeoutMs })
        : connection.query(sql));
      result = { rows: isMysql ? response[0] : response.rows };
    } catch (error) {
      result = { error: describeQueryError(error, 'query') };
      discardConnection = isMysql && error.code === 'PROTOCOL_SEQUENCE_TIMEOUT';
    }
    metrics.driverQueryMs = performance.now() - queryStarted;

    if (collectMetrics) {
      metrics.databaseStatement = null;
      if (isMysql && !discardConnection && (!result.error || result.error.databaseCanceled)) {
        try {
          const [[statement]] = await connection.query({ sql: mysqlStatementMetrics, timeout: config.timeout });
          metrics.databaseStatement = statement ?? null;
        } catch (error) {
          metrics.databaseMetricsError = error.code ?? error.message;
          discardConnection = error.code === 'PROTOCOL_SEQUENCE_TIMEOUT';
        }
      }
    }
    return { ...result, metrics };
  } finally {
    if (discardConnection) connection.destroy();
    else connection.release();
  }
}

export async function createDatabase(config) {
  const common = {
    host: config.host, port: config.port, database: config.database,
    user: config.user, password: config.password,
  };
  if (config.type === 'mysql') {
    const { createPool } = await import('mysql2/promise');
    const pool = createPool({
      ...common, connectionLimit: config.poolSize, multipleStatements: false,
      connectTimeout: config.timeout,
    });
    return {
      async query(sql, params = []) {
        const [rows] = await pool.query({ sql, timeout: config.timeout }, params);
        return rows;
      },
      queryReadOnly: (sql, collectMetrics, timeoutMs) => runReadOnly(pool, config, sql, collectMetrics, timeoutMs),
      end: () => pool.end(),
    };
  }
  const { Pool } = await import('pg');
  const pool = new Pool({
    ...common, max: config.poolSize, statement_timeout: config.timeout,
    connectionTimeoutMillis: config.timeout,
  });
  pool.on('error', () => { console.error('数据库空闲连接异常，请检查数据库状态'); });
  return {
    async query(sql, params = []) { return (await pool.query(sql, params)).rows; },
    queryReadOnly: (sql, collectMetrics, timeoutMs) => runReadOnly(pool, config, sql, collectMetrics, timeoutMs),
    end: () => pool.end(),
  };
}
