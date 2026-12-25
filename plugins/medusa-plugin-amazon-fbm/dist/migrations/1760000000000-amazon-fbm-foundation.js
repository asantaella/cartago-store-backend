class AmazonFbmFoundation1760000000000 {
  async up(queryRunner) {
    await queryRunner.query(`CREATE TABLE amazon_fbm_grant (
      environment text NOT NULL CHECK (environment IN ('mock', 'live')),
      seller_id text NOT NULL, admin_id text NOT NULL,
      permission text NOT NULL CHECK (permission IN ('amazon_fbm.read', 'amazon_fbm.pii', 'amazon_fbm.manage')),
      PRIMARY KEY (environment, seller_id, admin_id, permission)
    )`);
    await queryRunner.query(`CREATE TABLE amazon_fbm_job (
      id uuid PRIMARY KEY, environment text NOT NULL CHECK (environment IN ('mock', 'live')),
      seller_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('orders', 'offers', 'stock', 'reconciliation')),
      marketplace_id text, idempotency_key text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'partially_completed', 'failed')),
      lease_owner text, lease_token uuid, lease_expires_at timestamptz,
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (environment, seller_id, idempotency_key),
      CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
    )`);
    await queryRunner.query(`CREATE INDEX amazon_fbm_job_due ON amazon_fbm_job
      (environment, seller_id, status, lease_expires_at, created_at, id)
      WHERE status IN ('pending', 'running')`);
  }
  async down(queryRunner) {
    await queryRunner.query("DROP TABLE amazon_fbm_job");
    await queryRunner.query("DROP TABLE amazon_fbm_grant");
  }
}
module.exports = { AmazonFbmFoundation1760000000000 };
