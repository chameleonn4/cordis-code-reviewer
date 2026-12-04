import { Context, Service } from 'cordis';
import pg from 'pg';
import type { QueryResultRow } from 'pg';
import type { ReviewResult, ReviewFinding } from '../../types/index.js';

const { Pool } = pg;

interface ReviewResultRow extends QueryResultRow {
  id: string;
  target: string;
  total_findings: number;
  critical_count: number;
  error_count: number;
  warning_count: number;
  info_count: number;
  start_time: Date;
  end_time: Date;
  duration: number;
}

interface ReviewFindingRow extends QueryResultRow {
  id: string;
  type: ReviewFinding['type'];
  severity: ReviewFinding['severity'];
  message: string;
  description: string | null;
  file: string;
  line: number | null;
  column_number: number | null;
  code: string | null;
  suggestion: string | null;
  agent_id: string;
  created_at: Date;
}

interface ReviewIdRow extends QueryResultRow {
  id: string;
}

/**
 * 数据库服务配置
 */
export interface DatabaseConfig {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  max?: number; // 连接池最大连接数
}

declare module 'cordis' {
  interface Context {
    database: DatabaseService;
  }
}

/**
 * 数据库服务 - 管理PostgreSQL连接和数据操作
 *
 * 数据模型:
 * - ReviewResult: 一次审查任务的元信息（目标、时间、统计）
 * - ReviewFinding: 发现的每一个具体问题
 *
 * 设计原则:
 * - 只记录发现的问题，不记录"没问题"的文件
 * - 如果审查没发现问题，findings为空数组，summary.total=0
 * - 一次审查(ReviewResult)可以对应0到多个问题(ReviewFinding)
 */
export class DatabaseService extends Service<DatabaseConfig> {
  static [Service.provide] = 'database';

  private pool: pg.Pool;

  constructor(ctx: Context, config: DatabaseConfig = {}) {
    super(ctx, config);

    this.pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      max: config.max ?? 20,
    });

    ctx.logger('database').info('数据库服务已初始化', {
      host: config.host,
      database: config.database,
    });
  }

  /**
   * Cordis生命周期: 插件停止时关闭连接池
   */
  async stop() {
    await this.pool.end();
    try {
      this.ctx.logger('database').info('数据库连接池已关闭');
    } catch {
      // Context 正在 dispose，logger 不可用
    }
  }

  /**
   * 执行原始SQL查询（用于测试和特殊场景）
   */
  async query(text: string, params?: any[]) {
    return this.pool.query(text, params);
  }

  /**
   * 初始化数据库表结构
   */
  async initialize() {
    const logger = this.ctx.logger('database');
    logger.info('开始初始化数据库表结构...');

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // 创建审查结果表
      await client.query(`
        CREATE TABLE IF NOT EXISTS review_results (
          id VARCHAR(64) PRIMARY KEY,
          target TEXT NOT NULL,
          total_findings INTEGER NOT NULL DEFAULT 0,
          critical_count INTEGER NOT NULL DEFAULT 0,
          error_count INTEGER NOT NULL DEFAULT 0,
          warning_count INTEGER NOT NULL DEFAULT 0,
          info_count INTEGER NOT NULL DEFAULT 0,
          start_time TIMESTAMP NOT NULL,
          end_time TIMESTAMP NOT NULL,
          duration INTEGER NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // 创建审查发现表
      await client.query(`
        CREATE TABLE IF NOT EXISTS review_findings (
          id VARCHAR(64) PRIMARY KEY,
          review_id VARCHAR(64) NOT NULL REFERENCES review_results(id) ON DELETE CASCADE,
          type VARCHAR(50) NOT NULL,
          severity VARCHAR(20) NOT NULL,
          message TEXT NOT NULL,
          description TEXT,
          file TEXT NOT NULL,
          line INTEGER,
          column_number INTEGER,
          code TEXT,
          suggestion TEXT,
          agent_id VARCHAR(100) NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // 创建索引
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_findings_review_id ON review_findings(review_id)
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_findings_severity ON review_findings(severity)
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_results_target ON review_results(target)
      `);

      await client.query('COMMIT');
      logger.info('数据库表结构初始化完成');
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error('数据库初始化失败', { error });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 保存审查结果
   */
  async saveReviewResult(result: ReviewResult): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // 保存主结果
      await client.query(
        `
        INSERT INTO review_results
        (id, target, total_findings, critical_count, error_count, warning_count, info_count,
         start_time, end_time, duration)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `,
        [
          result.id,
          result.target,
          result.summary.total,
          result.summary.critical,
          result.summary.error,
          result.summary.warning,
          result.summary.info,
          result.startTime,
          result.endTime,
          result.duration,
        ]
      );

      // 保存所有发现
      for (const finding of result.findings) {
        await client.query(
          `
          INSERT INTO review_findings
          (id, review_id, type, severity, message, description, file, line, column_number,
           code, suggestion, agent_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        `,
          [
            finding.id,
            result.id,
            finding.type,
            finding.severity,
            finding.message,
            finding.description || null,
            finding.file,
            finding.line || null,
            finding.column || null,
            finding.code || null,
            finding.suggestion || null,
            finding.agentId,
          ]
        );
      }

      await client.query('COMMIT');
      this.ctx.logger('database').info('审查结果已保存', { reviewId: result.id });
    } catch (error) {
      await client.query('ROLLBACK');
      this.ctx.logger('database').error('保存审查结果失败', { error });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * 获取审查结果
   */
  async getReviewResult(reviewId: string): Promise<ReviewResult | null> {
    const client = await this.pool.connect();
    try {
      // 获取主结果
      const resultQuery = await client.query<ReviewResultRow>(
        'SELECT * FROM review_results WHERE id = $1',
        [reviewId]
      );

      if (resultQuery.rows.length === 0) {
        return null;
      }

      const row = resultQuery.rows[0];

      // 获取所有发现
      const findingsQuery = await client.query<ReviewFindingRow>(
        'SELECT * FROM review_findings WHERE review_id = $1 ORDER BY severity DESC, line ASC',
        [reviewId]
      );

      const findings: ReviewFinding[] = findingsQuery.rows.map((f) => ({
        id: f.id,
        type: f.type,
        severity: f.severity,
        message: f.message,
        description: f.description ?? undefined,
        file: f.file,
        line: f.line ?? undefined,
        column: f.column_number ?? undefined,
        code: f.code ?? undefined,
        suggestion: f.suggestion ?? undefined,
        agentId: f.agent_id,
        createdAt: f.created_at,
      }));

      return {
        id: row.id,
        target: row.target,
        findings,
        summary: {
          total: row.total_findings,
          critical: row.critical_count,
          error: row.error_count,
          warning: row.warning_count,
          info: row.info_count,
        },
        startTime: row.start_time,
        endTime: row.end_time,
        duration: row.duration,
      };
    } finally {
      client.release();
    }
  }

  /**
   * 获取最近的审查结果列表
   */
  async getRecentReviews(limit = 10): Promise<ReviewResult[]> {
    const client = await this.pool.connect();
    try {
      const query = await client.query<ReviewIdRow>(
        'SELECT * FROM review_results ORDER BY created_at DESC LIMIT $1',
        [limit]
      );

      const results: ReviewResult[] = [];
      for (const row of query.rows) {
        const result = await this.getReviewResult(row.id);
        if (result) {
          results.push(result);
        }
      }

      return results;
    } finally {
      client.release();
    }
  }
}

export default DatabaseService;
