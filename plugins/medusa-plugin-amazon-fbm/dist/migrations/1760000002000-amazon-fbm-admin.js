class AmazonFbmAdmin1760000002000 {
  async up(queryRunner) {
    await queryRunner.query(`CREATE TABLE amazon_fbm_admin_audit (
      id uuid PRIMARY KEY,
      environment text NOT NULL CHECK (environment IN ('mock','live')),
      seller_id text NOT NULL, actor text, order_id text NOT NULL,
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      outcome text NOT NULL CHECK (outcome IN ('success','denied','not_found','unavailable'))
    )`);
    await queryRunner.query(`CREATE INDEX amazon_fbm_admin_audit_scope
      ON amazon_fbm_admin_audit(environment,seller_id,occurred_at,id)`);
    await queryRunner.query(`ALTER TABLE amazon_fbm_job
      ADD COLUMN progress jsonb NOT NULL DEFAULT '{"processed":0,"succeeded":0,"failed":0,"total":null}'::jsonb,
      ADD COLUMN issues jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN marketplace_results jsonb NOT NULL DEFAULT '{}'::jsonb`);
  }
  async down(queryRunner) {
    await queryRunner.query(`ALTER TABLE amazon_fbm_job DROP COLUMN marketplace_results,
      DROP COLUMN issues, DROP COLUMN progress`);
    await queryRunner.query('DROP TABLE amazon_fbm_admin_audit');
  }
}
module.exports = { AmazonFbmAdmin1760000002000 };
