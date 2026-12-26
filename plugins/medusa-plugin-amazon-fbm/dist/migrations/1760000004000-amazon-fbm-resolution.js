class AmazonFbmResolution1760000004000 {
  async up(queryRunner) {
    await queryRunner.query(`ALTER TABLE amazon_fbm_job DROP CONSTRAINT amazon_fbm_job_kind_check,
      ADD CONSTRAINT amazon_fbm_job_kind_check CHECK (kind IN ('orders','offers','stock','reconciliation','incident_review'))`);
    // The durable command for one incident review job. Admin identity and operator
    // reasons only; never buyer data or provider payloads.
    await queryRunner.query(`CREATE TABLE amazon_fbm_resolution (
      job_id uuid PRIMARY KEY REFERENCES amazon_fbm_job(id),
      environment text NOT NULL CHECK (environment IN ('mock','live')), seller_id text NOT NULL,
      incident_id uuid NOT NULL, actor text NOT NULL, request jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
  }
  async down(queryRunner) {
    await queryRunner.query("DROP TABLE amazon_fbm_resolution");
    await queryRunner.query("DELETE FROM amazon_fbm_job WHERE kind='incident_review'");
    await queryRunner.query(`ALTER TABLE amazon_fbm_job DROP CONSTRAINT amazon_fbm_job_kind_check,
      ADD CONSTRAINT amazon_fbm_job_kind_check CHECK (kind IN ('orders','offers','stock','reconciliation'))`);
  }
}
module.exports = { AmazonFbmResolution1760000004000 };
